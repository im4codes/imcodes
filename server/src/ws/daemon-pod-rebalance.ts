import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import type { ClusterPubSubBus } from '../enterprise-contract.js';
import { getClusterPubSubBus } from '../enterprise-host.js';
import { getPodIdentity } from '../util/pod-identity.js';
import logger from '../util/logger.js';
import { WsBridge } from './bridge.js';
import { abandonAllForTarget } from './machine-exec-registry.js';
import { abandonAllComputerUseForTarget } from './computer-use-registry.js';
import { abandonAllExternalMcpForTarget } from './external-mcp-registry.js';
import { abandonAllCollabHistoryForTarget } from './collab-history-registry.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { REMOTE_DESKTOP_TERMINAL_REASON, type RemoteDesktopTerminalReason } from '../../../shared/remote-desktop.js';
import { MACHINE_TERMINAL_ERROR, type MachineTerminalErrorCode } from '../../../shared/machine-terminal.js';
import { revokeRetainedMachineTerminalsForServer } from './machine-terminal-router.js';
import {
  MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
  handleMachineAdmissionCacheNotifyPayload,
  invalidateMachineAdmissionCache,
  setMachineAdmissionCacheListenerHealth,
  setMachineAdmissionCacheNotifier,
  type MachineAdmissionCacheScope,
} from '../share/machine-admission-cache.js';
export { MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL };
import {
  COLLAB_NOTIFY_CHANNEL,
  COLLAB_RPC_NOTIFY_CHANNEL,
  COLLAB_LIMITS,
  type CollabPgNotifyPayload,
  type CollabRpcNotifyPayload,
} from '../../../shared/cross-server-collab.js';
import {
  QUICK_COLLAB_NOTIFY_CHANNEL,
  QUICK_COLLAB_NOTIFY_KINDS,
  type QuickCollabNotifyKind,
} from '../../../shared/quick-collab-agents.js';

/** PostgreSQL NOTIFY/LISTEN channel carrying daemon WS rebalance hints across pods. */
export const DAEMON_REBALANCE_NOTIFY_CHANNEL = 'imcodes_daemon_rebalance';

/** PostgreSQL channel for execution disable and node revocation across pods. */
export const MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL = 'imcodes_machine_stop_execution';
const PG_NOTIFY_PAYLOAD_LIMIT = 8_000;

/** PostgreSQL NOTIFY/LISTEN channel carrying shared_context.acl_invalidated broadcasts across pods. */
export const SHARED_CONTEXT_ACL_NOTIFY_CHANNEL = 'imcodes_shared_context_acl_invalidated';

/** PostgreSQL NOTIFY/LISTEN channel triggering cross-pod shared_context.runtime_config.apply pushes. */
export const SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL = 'imcodes_shared_context_runtime_config';

/** PostgreSQL NOTIFY/LISTEN channel triggering cross-pod cli_control.policy pushes. */
export const CLI_CONTROL_POLICY_NOTIFY_CHANNEL = 'imcodes_cli_control_policy';

/** PostgreSQL NOTIFY/LISTEN channel triggering cross-pod daemon.claim_updated transitions. */
export const CLAIM_STATE_NOTIFY_CHANNEL = 'imcodes_claim_state_push';

/** PostgreSQL NOTIFY/LISTEN channel triggering cross-pod supervisor_defaults.changed pushes. */
export const SUPERVISION_DEFAULTS_NOTIFY_CHANNEL = 'imcodes_supervision_defaults';

/** PostgreSQL NOTIFY/LISTEN channel dispatching cross-pod cloud_doc.summary_request without excerpt bloat. */
export const CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL = 'imcodes_cloud_doc_auto_summary';

/** PostgreSQL NOTIFY/LISTEN channel returning synchronous daemon accept/reject ACKs across pods. */
export const CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL = 'imcodes_cloud_doc_auto_summary_ack';

/** PostgreSQL NOTIFY/LISTEN channel waking remote pods to deliver queued cross-server collab messages. */
export const CROSS_SERVER_COLLAB_NOTIFY_CHANNEL = COLLAB_NOTIFY_CHANNEL;

/** PostgreSQL NOTIFY/LISTEN channel relaying cross-server collab RPCs between source & target pods. */
export const CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL = COLLAB_RPC_NOTIFY_CHANNEL;

const REBALANCER_NOTIFY_CHANNELS = [
  DAEMON_REBALANCE_NOTIFY_CHANNEL,
  SHARED_CONTEXT_ACL_NOTIFY_CHANNEL,
  SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL,
  CLI_CONTROL_POLICY_NOTIFY_CHANNEL,
  CLAIM_STATE_NOTIFY_CHANNEL,
  SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
  CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
  CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL,
  MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL,
  MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
  CROSS_SERVER_COLLAB_NOTIFY_CHANNEL,
  CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL,
  QUICK_COLLAB_NOTIFY_CHANNEL,
] as const;

const DEFAULT_ACL_POLL_MS = 1_000;
const DEFAULT_ACL_RECEIVER_LEASE_MS = 300_000;
const DEFAULT_ACL_RETENTION_MS = 900_000;
const DB_NOW_MS_SQL = '(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint';

export interface SharedContextAclPodNotification {
  eventId?: string;
  originPodId: string;
  ts: number;
  payload: Record<string, unknown>;
  extraUserIds?: string[];
  extraTeamIds?: string[];
}

const activeAclConsumersByDb = new WeakMap<object, Set<DaemonPodRebalancer>>();

export function getActiveSharedContextAclReceiverIds(
  db: object | null | undefined,
  originPodId?: string,
): string[] {
  if (!db) return [];
  const consumers = activeAclConsumersByDb.get(db);
  if (!consumers) return [];
  const out: string[] = [];
  for (const consumer of consumers) {
    if (!originPodId || consumer.getPodIdentityValue() === originPodId) {
      out.push(consumer.getAclReceiverId());
    }
  }
  return out;
}

export async function wakeActiveSharedContextAclConsumers(
  db: object | null | undefined,
  originPodId?: string,
): Promise<boolean> {
  if (!db) return false;
  const consumers = activeAclConsumersByDb.get(db);
  if (!consumers) return false;
  const matching: DaemonPodRebalancer[] = [];
  for (const consumer of consumers) {
    if (!originPodId || consumer.getPodIdentityValue() === originPodId) {
      matching.push(consumer);
    }
  }
  if (matching.length === 0) return false;
  await Promise.all(matching.map((consumer) => consumer.wakeSharedContextAclRecovery()));
  return true;
}

function isMissingAclOutboxRelationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /relation ["']?shared_context_acl_(?:receivers|invalidations)["']? does not exist/i.test(msg);
}

/** RFC 6455 Service Restart — triggers prompt, clean daemon reconnect without credential revocation. */
export const DAEMON_REBALANCE_WS_CLOSE_CODE = 1012;
export const DAEMON_REBALANCE_WS_CLOSE_REASON = 'pod_rebalance';

const DEFAULT_MIN_CONNECTION_AGE_MS = 5_000;
const DEFAULT_PUBLISH_COOLDOWN_MS = 15_000;
const DEFAULT_KICK_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_EVENT_AGE_MS = 30_000;
const DEFAULT_MAX_TRACKED_ENTRIES = 4_096;
const DEFAULT_PG_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_PG_LISTEN_TIMEOUT_MS = 5_000;
const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export interface DaemonRebalanceNotification {
  serverId: string;
  requesterPodId: string;
  ts: number;
}

interface MachineStopExecutionNotification {
  originPodId: string;
  serverIds: string[];
  revoke: boolean;
}

export interface RebalanceBridgeTarget {
  stopAllRemoteDesktop?: (reason: RemoteDesktopTerminalReason) => void;
  stopAllMachineTerminals?: (reason: MachineTerminalErrorCode | string) => void;
  kickDaemon?: () => void;
  rebalanceDaemonConnection(minConnectionAgeMs?: number, requesterPodId?: string, now?: number): boolean;
  isDaemonConnected?: () => boolean;
  isFullDaemonConnected?: () => boolean;
  supportsCloudDocSummaryAck?: () => boolean;
  sendCloudDocSummaryWithOutcome?: (
    serializedFrame: string,
    requestId: string,
    timeoutMs?: number,
  ) => Promise<'sent' | 'not_sent' | 'uncertain' | 'queue_full' | 'rejected'>;
  sendToDaemonLiveWithOutcome?: (message: string, timeoutMs?: number) => Promise<'sent' | 'not_sent' | 'uncertain'>;
  sendToDaemonLiveAsync?: (message: string, timeoutMs?: number) => Promise<boolean>;
  sendToDaemon?: (message: string) => boolean;
}

export interface RuntimeConfigPushPodNotification {
  originPodId: string;
  ts: number;
  userId: string;
  serverIds: string[];
}

export interface CliControlPolicyPodNotification {
  originPodId: string;
  ts: number;
  userId: string;
  serverId: string;
}

export interface SupervisionDefaultsPushPodNotification {
  originPodId: string;
  ts: number;
  userId: string;
  serverIds: string[];
  sourceServerId?: string;
  includeDeviceOverrideServers?: boolean;
  broadcastNonDeveloperModePref?: boolean;
  broadcastUiTreeBlocklistPref?: boolean;
  broadcastLocalPreviewBookmarksPref?: boolean;
}

export interface CloudDocAutoSummaryPodNotification {
  originPodId: string;
  ts: number;
  docId: string;
  userId: string;
  contentSha256: string;
  targetServerIds: string[];
  attempt?: number;
  allowManualOverride?: boolean;
  requireSummaryAck?: boolean;
  claimToken?: string;
  requestId?: string;
  queueTimeoutMs?: number;
}

export interface CloudDocAutoSummaryPodAck {
  requestId: string;
  originPodId: string;
  ts: number;
  status: 'accepted' | 'rejected' | 'uncertain';
  reason?: 'queue_full' | 'unavailable' | 'stale' | 'rejected';
  serverId?: string;
}

export interface ClaimStatePushPodNotification {
  originPodId: string;
  ts: number;
  serverId: string;
  userId: string;
  teamId?: string | null;
  nodeId?: string;
  serverName?: string;
}

export type ClaimStatePushPodHandler = (
  db: Database,
  notification: ClaimStatePushPodNotification,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
) => Promise<void> | void;

export type CollabNotifyPodHandler = (
  db: Database,
  notification: CollabPgNotifyPayload,
) => Promise<boolean | void> | boolean | void;

export type CollabRpcPodHandler = (
  db: Database,
  notification: CollabRpcNotifyPayload,
) => Promise<void> | void;

export type RuntimeConfigPushPodHandler = (
  db: Database,
  notification: RuntimeConfigPushPodNotification,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
) => Promise<void> | void;

export type CliControlPolicyPushPodHandler = (
  db: Database,
  notification: CliControlPolicyPodNotification,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
) => Promise<void> | void;

export type SupervisionDefaultsPushPodHandler = (
  db: Database,
  notification: SupervisionDefaultsPushPodNotification,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
) => Promise<void> | void;

export type CloudDocAutoSummaryPodHandler = (
  db: Database,
  notification: CloudDocAutoSummaryPodNotification,
  findBridge: (serverId: string) => RebalanceBridgeTarget | undefined,
  context?: {
    rebalancer: Pick<DaemonPodRebalancer, 'isPgListening' | 'publishCloudDocAutoSummaryDispatch'>;
    now: () => number;
  },
) => Promise<void> | void;

let defaultRuntimeConfigPushHandler: RuntimeConfigPushPodHandler | null = null;
let defaultCliControlPolicyPushHandler: CliControlPolicyPushPodHandler | null = null;
let defaultSupervisionDefaultsPushHandler: SupervisionDefaultsPushPodHandler | null = null;
let defaultCloudDocAutoSummaryHandler: CloudDocAutoSummaryPodHandler | null = null;
let defaultClaimStatePushHandler: ClaimStatePushPodHandler | null = null;
export type QuickCollabNotifyPodHandler = (
  db: Database,
  payload: {
    originPodId: string;
    ts: number;
    kind: QuickCollabNotifyKind;
    messageId: string;
    serverId: string;
    correlationId?: string;
    threadId?: string;
    hostSessionKey?: string;
    count?: number;
    closedBy?: string | null;
    closedReason?: string | null;
    voteId?: string;
    approvalId?: string;
  },
) => Promise<void> | void;

let defaultCollabNotifyHandler: CollabNotifyPodHandler | null = null;
let defaultCollabRpcHandler: CollabRpcPodHandler | null = null;
let defaultQuickCollabNotifyHandler: QuickCollabNotifyPodHandler | null = null;

export function setDefaultCollabNotifyHandler(handler: CollabNotifyPodHandler | null): void {
  defaultCollabNotifyHandler = handler;
}

export function setDefaultCollabRpcHandler(handler: CollabRpcPodHandler | null): void {
  defaultCollabRpcHandler = handler;
}

export function setDefaultQuickCollabNotifyHandler(handler: QuickCollabNotifyPodHandler | null): void {
  defaultQuickCollabNotifyHandler = handler;
}

export function setDefaultClaimStatePushHandler(handler: ClaimStatePushPodHandler | null): void {
  defaultClaimStatePushHandler = handler;
}

export function setDefaultRuntimeConfigPushHandler(handler: RuntimeConfigPushPodHandler | null): void {
  defaultRuntimeConfigPushHandler = handler;
}

export function setDefaultCliControlPolicyPushHandler(handler: CliControlPolicyPushPodHandler | null): void {
  defaultCliControlPolicyPushHandler = handler;
}

export function setDefaultSupervisionDefaultsPushHandler(handler: SupervisionDefaultsPushPodHandler | null): void {
  defaultSupervisionDefaultsPushHandler = handler;
}

export function setDefaultCloudDocAutoSummaryHandler(handler: CloudDocAutoSummaryPodHandler | null): void {
  defaultCloudDocAutoSummaryHandler = handler;
}

export interface PgListenerClient {
  connect(): Promise<unknown>;
  query: (sql: string) => Promise<unknown>;
  on: (event: string, listener: (...args: any[]) => void) => void;
  end: () => Promise<unknown>;
}

export interface DaemonPodRebalancerOptions {
  podId?: () => string;
  now?: () => number;
  minConnectionAgeMs?: number;
  publishCooldownMs?: number;
  kickCooldownMs?: number;
  maxEventAgeMs?: number;
  maxTrackedEntries?: number;
  connectTimeoutMs?: number;
  listenTimeoutMs?: number;
  aclPollMs?: number;
  findBridge?: (serverId: string) => RebalanceBridgeTarget | undefined;
  pgClientFactory?: (connectionString: string) => PgListenerClient;
  clusterPubSubBus?: ClusterPubSubBus;
  deliverSharedContextAcl?: (
    db: Database,
    payload: Record<string, unknown>,
    extraUserIds: string[],
    extraTeamIds: string[],
  ) => Promise<void> | void;
  deliverRuntimeConfigPush?: RuntimeConfigPushPodHandler;
  deliverCliControlPolicyPush?: CliControlPolicyPushPodHandler;
  deliverCloudDocAutoSummary?: CloudDocAutoSummaryPodHandler;
}

type QueryableDb = Pick<Database, 'query'>;

function isPostgresUrl(connectionString: string | undefined): connectionString is string {
  if (!connectionString) return false;
  const trimmed = connectionString.trim().toLowerCase();
  return trimmed.startsWith('postgres://') || trimmed.startsWith('postgresql://');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function recordBoundedTimestamp(
  map: Map<string, number>,
  key: string,
  now: number,
  ttlMs: number,
  maxEntries: number,
): void {
  if (maxEntries <= 0) return;
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    for (const [existingKey, ts] of map) {
      if (now - ts >= ttlMs) {
        map.delete(existingKey);
      }
      if (map.size < maxEntries) break;
    }
    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(key, now);
}

/**
 * Coordinates cross-pod daemon WebSocket rebalancing via PostgreSQL LISTEN/NOTIFY
 * when consistent-hash ring drift leaves a daemon pinned on Pod A while browser/HTTP
 * traffic for that server lands on Pod B.
 */
export class DaemonPodRebalancer {
  readonly aclReceiverId = randomUUID();
  private readonly getPodId: () => string;
  private readonly getNow: () => number;
  private readonly minConnectionAgeMs: number;
  private readonly publishCooldownMs: number;
  private readonly kickCooldownMs: number;
  private readonly maxEventAgeMs: number;
  private readonly maxTrackedEntries: number;
  private readonly connectTimeoutMs: number;
  private readonly listenTimeoutMs: number;
  private readonly aclPollMs: number;
  private readonly findBridge: (serverId: string) => RebalanceBridgeTarget | undefined;
  private readonly pgClientFactory?: (connectionString: string) => PgListenerClient;
  private readonly clusterPubSubBusOption?: ClusterPubSubBus;
  private readonly deliverSharedContextAcl?: (
    db: Database,
    payload: Record<string, unknown>,
    extraUserIds: string[],
    extraTeamIds: string[],
  ) => Promise<void> | void;
  private deliverRuntimeConfigPush?: RuntimeConfigPushPodHandler;
  private deliverCliControlPolicyPush?: CliControlPolicyPushPodHandler;
  private deliverCloudDocAutoSummary?: CloudDocAutoSummaryPodHandler;

  private readonly publishCooldowns = new Map<string, number>();
  private readonly kickCooldowns = new Map<string, number>();
  private readonly pendingCloudDocSummaryAcks = new Map<string, {
    resolve: (ack: CloudDocAutoSummaryPodAck | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingCollabRpcWaiters = new Map<string, {
    resolve: (completed: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly retiredClients = new WeakSet<PgListenerClient>();

  private running = false;
  private startGeneration = 0;
  private pgListening = false;
  private clusterBusListening = false;
  private activeClusterBus: ClusterPubSubBus | null = null;
  private activeClusterBusGen: number | null = null;
  private readonly pendingClusterBusStarts = new Map<number, ClusterPubSubBus>();
  private readonly busStopInFlight = new WeakMap<ClusterPubSubBus, Promise<void>>();
  private busUnsubscribers: Array<() => Promise<void> | void> = [];
  private connectionString: string | undefined;
  private db: QueryableDb | null = null;
  private fullDb: Database | null = null;
  private listenerClient: PgListenerClient | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private aclPollTimer: ReturnType<typeof setInterval> | null = null;
  private aclPollInFlight: Promise<void> | null = null;
  private aclPollAgain = false;
  private aclBootCatchupFloorMs = 0;
  private aclNextCleanupAt = 0;

  constructor(options?: DaemonPodRebalancerOptions) {
    this.getPodId = options?.podId ?? getPodIdentity;
    this.getNow = options?.now ?? (() => Date.now());
    this.minConnectionAgeMs = options?.minConnectionAgeMs ?? DEFAULT_MIN_CONNECTION_AGE_MS;
    this.publishCooldownMs = options?.publishCooldownMs ?? DEFAULT_PUBLISH_COOLDOWN_MS;
    this.kickCooldownMs = options?.kickCooldownMs ?? DEFAULT_KICK_COOLDOWN_MS;
    this.maxEventAgeMs = options?.maxEventAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS;
    this.maxTrackedEntries = options?.maxTrackedEntries ?? DEFAULT_MAX_TRACKED_ENTRIES;
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_PG_CONNECT_TIMEOUT_MS;
    this.listenTimeoutMs = options?.listenTimeoutMs ?? DEFAULT_PG_LISTEN_TIMEOUT_MS;
    this.aclPollMs = options?.aclPollMs ?? DEFAULT_ACL_POLL_MS;
    this.findBridge = options?.findBridge ?? ((serverId) => WsBridge.find(serverId));
    this.pgClientFactory = options?.pgClientFactory;
    this.clusterPubSubBusOption = options?.clusterPubSubBus;
    this.deliverSharedContextAcl = options?.deliverSharedContextAcl;
    this.deliverRuntimeConfigPush = options?.deliverRuntimeConfigPush;
    this.deliverCliControlPolicyPush = options?.deliverCliControlPolicyPush;
    this.deliverCloudDocAutoSummary = options?.deliverCloudDocAutoSummary;
  }

  setRuntimeConfigPushHandler(handler: RuntimeConfigPushPodHandler | null): void {
    this.deliverRuntimeConfigPush = handler ?? undefined;
  }

  setCloudDocAutoSummaryHandler(handler: CloudDocAutoSummaryPodHandler | null): void {
    this.deliverCloudDocAutoSummary = handler ?? undefined;
  }

  isPgListening(): boolean {
    return this.pgListening || this.clusterBusListening;
  }

  isClusterBusListening(): boolean {
    return this.clusterBusListening;
  }

  private resolveClusterBus(): ClusterPubSubBus | null {
    return this.activeClusterBus ?? this.clusterPubSubBusOption ?? getClusterPubSubBus();
  }

  getPublishCooldownSize(): number {
    return this.publishCooldowns.size;
  }

  getKickCooldownSize(): number {
    return this.kickCooldowns.size;
  }

  getPodIdentityValue(): string {
    return this.getPodId();
  }

  getAclReceiverId(): string {
    return this.aclReceiverId;
  }

  async start(connectionString?: string, db?: Database): Promise<void> {
    this.stopReconnectTimer();
    this.stopAclPollTimer();
    const prevClient = this.listenerClient;
    const prevDb = this.fullDb;
    this.listenerClient = null;
    this.startGeneration += 1;
    this.pgListening = false;
    this.connectionString = connectionString;
    this.db = db ?? null;
    this.fullDb = db ?? null;
    this.running = true;
    this.reconnectAttempts = 0;
    this.aclNextCleanupAt = 0;
    const gen = this.startGeneration;
    if (this.activeClusterBus || this.busUnsubscribers.length > 0) {
      await this.teardownClusterBus();
    }
    if (prevDb && prevDb !== db) {
      this.unregisterLocalReceiver(prevDb);
    }
    if (prevClient) {
      await this.retireClient(prevClient);
    }
    const clusterBus = this.clusterPubSubBusOption ?? getClusterPubSubBus();
    if (!this.running || gen !== this.startGeneration || (!clusterBus && !isPostgresUrl(connectionString))) {
      return;
    }
    if (db && typeof db.execute === 'function' && typeof db.query === 'function') {
      const preBootDaemon = WsBridge.getEarliestConnectedDaemonAt();
      let recSet = activeAclConsumersByDb.get(db);
      if (!recSet) {
        recSet = new Set<DaemonPodRebalancer>();
        activeAclConsumersByDb.set(db, recSet);
      }
      recSet.add(this);
      try {
        await db.execute(
          `INSERT INTO shared_context_acl_receivers (id, expires_at)
           VALUES ($1, ${DB_NOW_MS_SQL} + $2)
           ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
          [this.aclReceiverId, DEFAULT_ACL_RECEIVER_LEASE_MS],
        );
      } catch (err) {
        if (!isMissingAclOutboxRelationError(err)) {
          logger.warn({ err }, 'Shared-context ACL receiver registration failed');
        }
      }
      const postRegisterDaemon = preBootDaemon ?? WsBridge.getEarliestConnectedDaemonAt();
      this.aclBootCatchupFloorMs = postRegisterDaemon !== null
        ? Math.max(0, postRegisterDaemon - 2_000)
        : Number.MAX_SAFE_INTEGER;
      this.startAclPollTimer(gen);
      this.wakeSharedContextAclRecovery();
    }
    if (clusterBus) {
      if (db) setMachineAdmissionCacheListenerHealth(db, { required: true, healthy: false });
      await this.connectClusterBus(gen, clusterBus);
      return;
    }
    if (db) setMachineAdmissionCacheListenerHealth(db, { required: true, healthy: false });
    await this.connectPgListener(gen);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.startGeneration += 1;
    this.pgListening = false;
    const stoppedDb = this.fullDb;
    this.connectionString = undefined;
    this.db = null;
    this.fullDb = null;
    this.stopReconnectTimer();
    this.stopAclPollTimer();
    if (this.activeClusterBus || this.busUnsubscribers.length > 0) {
      await this.teardownClusterBus();
    }
    const client = this.listenerClient;
    this.listenerClient = null;
    await this.retireClient(client);
    if (stoppedDb) {
      setMachineAdmissionCacheListenerHealth(stoppedDb, { required: false, healthy: true });
    }
    await this.aclPollInFlight?.catch(() => {});
    if (stoppedDb && typeof stoppedDb.execute === 'function') {
      this.unregisterLocalReceiver(stoppedDb);
      await stoppedDb.execute('DELETE FROM shared_context_acl_receivers WHERE id = $1', [this.aclReceiverId])
        .catch((err) => {
          if (!isMissingAclOutboxRelationError(err)) {
            logger.warn({ err }, 'Failed to unregister shared-context ACL receiver');
          }
        });
    } else if (stoppedDb) {
      this.unregisterLocalReceiver(stoppedDb);
    }
    this.publishCooldowns.clear();
    this.kickCooldowns.clear();
    for (const [, waiter] of this.pendingCloudDocSummaryAcks) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.pendingCloudDocSummaryAcks.clear();
    for (const [, waiter] of this.pendingCollabRpcWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.pendingCollabRpcWaiters.clear();
  }

  /**
   * Request a cross-pod daemon rebalance when an authenticated `/api/server/:serverId/...`
   * request on Pod B observes `!isDaemonConnected()` or `daemon_offline` for `serverId`.
   * Rate-limited per `serverId`, gated on an active PostgreSQL runtime, and fire-and-forget.
   */
  requestDaemonRebalance(serverId: string, dbOverride?: Partial<QueryableDb> | null): void {
    if (typeof serverId !== 'string' || serverId.length === 0) return;
    const bus = this.resolveClusterBus();
    if (!this.running || (!bus && !isPostgresUrl(this.connectionString))) return;

    const now = this.getNow();
    const lastPublished = this.publishCooldowns.get(serverId);
    if (lastPublished !== undefined && now - lastPublished < this.publishCooldownMs) {
      return;
    }

    const queryable: QueryableDb | null = (this.db && typeof this.db.query === 'function')
      ? this.db
      : (dbOverride && typeof dbOverride.query === 'function')
        ? (dbOverride as QueryableDb)
        : null;
    if (!bus && !queryable) return;

    recordBoundedTimestamp(
      this.publishCooldowns,
      serverId,
      now,
      this.publishCooldownMs,
      this.maxTrackedEntries,
    );

    const requesterPodId = this.getPodId();
    const payload = JSON.stringify({
      serverId,
      requesterPodId,
      ts: now,
    } satisfies DaemonRebalanceNotification);

    void this.publishToBusOrPg(queryable, DAEMON_REBALANCE_NOTIFY_CHANNEL, payload)
      .catch((err) => {
        logger.debug({ serverId, requesterPodId, err }, 'Failed to publish daemon rebalance notify (non-fatal)');
      });
  }

  private stopMachineExecutionLocally(serverId: string, revoke: boolean): void {
    abandonAllForTarget(serverId);
    abandonAllComputerUseForTarget(serverId);
    abandonAllExternalMcpForTarget(serverId);
    abandonAllCollabHistoryForTarget(serverId);
    const stopReason = revoke
      ? MACHINE_TERMINAL_ERROR.AUTHORITY_REVOKED
      : MACHINE_TERMINAL_ERROR.EXEC_DISABLED;
    revokeRetainedMachineTerminalsForServer(serverId, stopReason);
    const bridge = this.findBridge(serverId);
    if (!bridge) return;
    try {
      bridge.stopAllRemoteDesktop?.(revoke
        ? REMOTE_DESKTOP_TERMINAL_REASON.AUTHORITY_REVOKED
        : REMOTE_DESKTOP_TERMINAL_REASON.EXECUTION_DISABLED);
    } finally {
      try {
        bridge.stopAllMachineTerminals?.(stopReason);
      } finally {
        if (revoke) bridge.kickDaemon?.();
      }
    }
  }

  /** Apply only after the database update has succeeded. PG delivery is best-effort. */
  async stopMachineExecution(db: QueryableDb, serverIds: string[], revoke = false): Promise<void> {
    const ids = [...new Set(serverIds)];
    if (ids.length > 0) {
      invalidateMachineAdmissionCache(db as Database, {
        serverIds: ids,
        reason: revoke ? 'machine_revoked' : 'exec_enabled',
      });
      if (revoke) {
        try {
          await (db as Database).query(
            `UPDATE servers
                SET external_mcp_catalog = NULL,
                    external_mcp_catalog_owner = NULL,
                    external_mcp_catalog_epoch = GREATEST(COALESCE(external_mcp_catalog_epoch, 0), 0) + 1
              WHERE id = ANY($1::text[])
                AND node_role = $2`,
            [ids, NODE_ROLE.CONTROLLED],
          );
        } catch (err) {
          logger.warn({ err, serverIds: ids }, 'Failed to clear external_mcp_catalog on revoke');
        }
      }
    }
    for (const id of ids) {
      this.applyMachineStop(id, revoke);
    }
    if (!this.isPgListening() || ids.length === 0) return;

    const envelope: MachineStopExecutionNotification = {
      originPodId: this.getPodId(), serverIds: [], revoke,
    };
    const overhead = Buffer.byteLength(JSON.stringify(envelope));
    let bytes = overhead;
    const publish = async () => {
      try {
        await this.publishToBusOrPg(db, MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL, JSON.stringify(envelope));
      } catch (err) {
        logger.warn({ err }, 'Machine execution stop NOTIFY failed');
      }
    };
    // A global switch can cover more devices than a single NOTIFY payload holds.
    for (const id of ids) {
      const size = Buffer.byteLength(JSON.stringify(id)) + 1;
      if (bytes + size >= PG_NOTIFY_PAYLOAD_LIMIT && envelope.serverIds.length > 0) {
        await publish();
        envelope.serverIds = [];
        bytes = overhead;
      }
      envelope.serverIds.push(id);
      bytes += size;
    }
    if (envelope.serverIds.length > 0) await publish();
  }

  private applyMachineStop(serverId: string, revoke: boolean): void {
    try {
      invalidateMachineAdmissionCache((this.fullDb ?? this.db) as Database | null, {
        serverId,
        reason: revoke ? 'machine_revoked' : 'exec_enabled',
      });
      this.stopMachineExecutionLocally(serverId, revoke);
    } catch (err) {
      logger.warn({ err, serverId }, 'Machine execution stop failed');
    }
  }

  private async handleMachineStopExecutionPayload(raw: string): Promise<void> {
    let event: Partial<MachineStopExecutionNotification> | null;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (!event || typeof event.originPodId !== 'string' || event.originPodId === this.getPodId()
      || typeof event.revoke !== 'boolean' || !Array.isArray(event.serverIds)
      || event.serverIds.length === 0 || !event.serverIds.every((id) => typeof id === 'string' && id.length > 0)
      || !this.db) return;

    // A delayed notification cannot take away permission that was restored in the meantime.
    const stopped = await this.db.query<{ id: string }>(
      `SELECT id FROM servers WHERE id = ANY($1::text[]) AND node_role = $2
       AND (revoked_at IS NOT NULL OR (NOT $3::boolean AND exec_enabled = false))`,
      [event.serverIds, NODE_ROLE.CONTROLLED, event.revoke],
    );
    for (const row of stopped) this.applyMachineStop(row.id, event.revoke);
  }

  /**
   * Process one PG NOTIFY payload on Pod A.
   * Returns true only if a sufficiently aged local daemon WS was closed.
   */
  handleNotificationPayload(raw: string): boolean {
    if (typeof raw !== 'string' || raw.length === 0) return false;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }

    if (!parsed || typeof parsed !== 'object') return false;
    const candidate = parsed as Partial<DaemonRebalanceNotification>;
    if (
      typeof candidate.serverId !== 'string'
      || candidate.serverId.length === 0
      || typeof candidate.requesterPodId !== 'string'
      || candidate.requesterPodId.length === 0
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
    ) {
      return false;
    }

    const myPodId = this.getPodId();
    if (candidate.requesterPodId === myPodId) {
      return false;
    }

    const now = this.getNow();
    const eventAgeMs = now - candidate.ts;
    if (eventAgeMs > this.maxEventAgeMs) {
      return false;
    }

    const bridge = this.findBridge(candidate.serverId);
    if (!bridge) {
      return false;
    }

    const lastKick = this.kickCooldowns.get(candidate.serverId);
    if (lastKick !== undefined && now - lastKick < this.kickCooldownMs) {
      return false;
    }

    const closed = bridge.rebalanceDaemonConnection(
      this.minConnectionAgeMs,
      candidate.requesterPodId,
      now,
    );
    if (closed) {
      recordBoundedTimestamp(
        this.kickCooldowns,
        candidate.serverId,
        now,
        this.kickCooldownMs,
        this.maxTrackedEntries,
      );
    }
    return closed;
  }

  /** Wake serialized recovery poll for missed `shared_context.acl_invalidated` outbox events. */
  async wakeSharedContextAclRecovery(): Promise<void> {
    if (!this.running || !this.fullDb || !isPostgresUrl(this.connectionString)) {
      return;
    }
    if (this.aclPollInFlight) {
      this.aclPollAgain = true;
      while (this.running && this.aclPollInFlight) {
        await this.aclPollInFlight;
      }
      return;
    }
    this.aclPollInFlight = this.pollSharedContextAclInvalidations()
      .catch((err) => {
        if (!isMissingAclOutboxRelationError(err)) {
          logger.warn({ err }, 'Shared-context ACL outbox recovery poll failed');
        }
      })
      .finally(() => {
        this.aclPollInFlight = null;
        if (this.aclPollAgain && this.running) {
          this.aclPollAgain = false;
          void this.wakeSharedContextAclRecovery();
        }
      });
    while (this.running && this.aclPollInFlight) {
      await this.aclPollInFlight;
    }
  }

  private unregisterLocalReceiver(db: object): void {
    const recSet = activeAclConsumersByDb.get(db);
    if (!recSet) return;
    recSet.delete(this);
    if (recSet.size === 0) activeAclConsumersByDb.delete(db);
  }

  private startAclPollTimer(gen: number): void {
    this.stopAclPollTimer();
    const intervalMs = Math.max(20, this.aclPollMs);
    this.aclPollTimer = setInterval(() => {
      if (!this.running || gen !== this.startGeneration) return;
      void this.wakeSharedContextAclRecovery();
    }, intervalMs);
    this.aclPollTimer.unref?.();
  }

  private stopAclPollTimer(): void {
    if (this.aclPollTimer) {
      clearInterval(this.aclPollTimer);
      this.aclPollTimer = null;
    }
  }

  private async deliverEnvelope(
    db: Database,
    payload: Record<string, unknown>,
    extraUserIds: string[],
    extraTeamIds: string[],
  ): Promise<void> {
    const deliver = this.deliverSharedContextAcl ?? (async (targetDb, pl, users, teams) => {
      const mod = await import('../util/memory-delete.js');
      await mod.deliverSharedContextAclInvalidatedLocally(
        targetDb,
        pl as unknown as import('../util/memory-delete.js').SharedContextAclInvalidationBroadcastPayload,
        users,
        teams,
      );
    });
    await deliver(db, payload, extraUserIds, extraTeamIds);
  }

  private async pollSharedContextAclInvalidations(): Promise<void> {
    const db = this.fullDb;
    if (!db || !this.running || typeof db.execute !== 'function' || typeof db.query !== 'function') return;

    await db.execute(
      `INSERT INTO shared_context_acl_receivers (id, expires_at)
       VALUES ($1, ${DB_NOW_MS_SQL} + $2)
       ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [this.aclReceiverId, DEFAULT_ACL_RECEIVER_LEASE_MS],
    );

    const pending = await db.query<{
      id: string;
      created_at: number;
      payload_json: unknown;
    }>(
      `SELECT id, created_at, payload_json
       FROM shared_context_acl_invalidations
       WHERE (recipients @> ARRAY[$1]::text[] OR created_at >= $2)
         AND NOT acknowledgements @> ARRAY[$1]::text[]
       ORDER BY created_at ASC, id ASC
       LIMIT 100`,
      [this.aclReceiverId, this.aclBootCatchupFloorMs],
    );

    for (const row of pending) {
      if (!this.running) return;
      let parsed: Partial<SharedContextAclPodNotification> | null = null;
      if (typeof row.payload_json === 'string') {
        try {
          parsed = JSON.parse(row.payload_json) as Partial<SharedContextAclPodNotification>;
        } catch {
          parsed = null;
        }
      } else if (row.payload_json && typeof row.payload_json === 'object') {
        parsed = row.payload_json as Partial<SharedContextAclPodNotification>;
      }

      if (parsed && parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)) {
        const extraUserIds = Array.isArray(parsed.extraUserIds)
          ? parsed.extraUserIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];
        const extraTeamIds = Array.isArray(parsed.extraTeamIds)
          ? parsed.extraTeamIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];
        await this.deliverEnvelope(db, parsed.payload, extraUserIds, extraTeamIds);
      }

      if (!this.running) return;
      await db.execute(
        `UPDATE shared_context_acl_invalidations
         SET acknowledgements = array_append(acknowledgements, $2)
         WHERE id = $1 AND NOT acknowledgements @> ARRAY[$2]::text[]`,
        [row.id, this.aclReceiverId],
      );
    }

    if (pending.length === 100) {
      this.aclPollAgain = true;
    }

    const now = this.getNow();
    if (now >= this.aclNextCleanupAt) {
      this.aclNextCleanupAt = now + 60_000;
      await db.execute(`DELETE FROM shared_context_acl_invalidations WHERE created_at < ${DB_NOW_MS_SQL} - $1`, [DEFAULT_ACL_RETENTION_MS]);
      await db.execute(`DELETE FROM shared_context_acl_receivers WHERE expires_at < ${DB_NOW_MS_SQL} - $1`, [DEFAULT_ACL_RETENTION_MS]);
    }
  }

  /**
   * Process one PG NOTIFY payload for cross-pod `shared_context.acl_invalidated` delivery.
   */
  async handleSharedContextAclPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object') return false;
    const candidate = parsed as Partial<SharedContextAclPodNotification>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || !candidate.payload
      || typeof candidate.payload !== 'object'
      || Array.isArray(candidate.payload)
    ) {
      return false;
    }
    if (candidate.originPodId === this.getPodId()) {
      return false;
    }
    if (typeof candidate.eventId === 'string' && candidate.eventId.length > 0 && this.fullDb) {
      await this.wakeSharedContextAclRecovery();
      return true;
    }
    const now = this.getNow();
    if (now - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    if (!db) return false;
    const extraUserIds = Array.isArray(candidate.extraUserIds)
      ? candidate.extraUserIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
    const extraTeamIds = Array.isArray(candidate.extraTeamIds)
      ? candidate.extraTeamIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
    await this.deliverEnvelope(db, candidate.payload, extraUserIds, extraTeamIds);
    return true;
  }

  private async publishToBusOrPg(
    db: QueryableDb | null | undefined,
    channel: string,
    payload: string,
  ): Promise<void> {
    const bus = this.resolveClusterBus();
    if (bus) {
      await bus.publish(channel, payload);
      return;
    }
    if (!db || typeof db.query !== 'function') {
      throw new Error('No ClusterPubSubBus or PG queryable db available');
    }
    await db.query('SELECT pg_notify($1, $2)', [channel, payload]);
  }

  private async publishChannelMessage(
    db: QueryableDb | null | undefined,
    channel: string,
    envelope: unknown,
    onError?: (err: unknown) => void,
  ): Promise<boolean> {
    const bus = this.resolveClusterBus();
    if (!bus && (!db || typeof db.query !== 'function')) return false;
    try {
      await this.publishToBusOrPg(db, channel, JSON.stringify(envelope));
      return true;
    } catch (err) {
      onError?.(err);
      return false;
    }
  }

  /** Publish a compact cross-pod hint for `shared_context.runtime_config.apply` (zero large payloads in NOTIFY). */
  async publishSharedContextRuntimeConfigPush(
    db: QueryableDb | null | undefined,
    input: { userId: string; serverIds: string[] },
  ): Promise<boolean> {
    if (input.serverIds.length === 0) return false;
    const envelope: RuntimeConfigPushPodNotification = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      userId: input.userId,
      serverIds: [...new Set(input.serverIds.filter((id) => typeof id === 'string' && id.trim().length > 0))],
    };
    if (envelope.serverIds.length === 0) return false;
    return this.publishChannelMessage(
      db,
      SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ userId: input.userId, err }, 'Failed to publish runtime config push notify (non-fatal)'),
    );
  }

  /** Publish a compact cross-pod cache invalidation hint on `imcodes_machine_admission_cache`.
   *  When `clusterBusOnly` is true, skips redundant `pg_notify` because `bumpDbAdmissionEpochAndNotify`
   *  already emitted it atomically inside PostgreSQL. */
  async publishMachineAdmissionCacheInvalidation(
    db: QueryableDb | null | undefined,
    scope: MachineAdmissionCacheScope,
    options?: { clusterBusOnly?: boolean },
  ): Promise<boolean> {
    const bus = this.resolveClusterBus();
    if (options?.clusterBusOnly && !bus) return false;
    if (!bus && (!db || typeof db.query !== 'function')) return false;
    let envelope: Record<string, unknown> = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      ...scope,
    };
    if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') >= PG_NOTIFY_PAYLOAD_LIMIT) {
      // Oversized list: fall back to a full flush so no affected id is ever dropped.
      envelope = {
        originPodId: this.getPodId(),
        ts: this.getNow(),
        all: true,
        ...(scope.reason ? { reason: scope.reason } : {}),
      };
    }
    return this.publishChannelMessage(
      db,
      MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ err }, 'Failed to publish machine admission cache invalidation notify (non-fatal)'),
    );
  }

  /** Publish a compact cross-pod hint for `cli_control.policy` revocation/update pushes. */
  async publishCliControlPolicyPush(
    db: QueryableDb | null | undefined,
    input: { userId: string; serverId: string },
  ): Promise<boolean> {
    if (!input.serverId.trim() || !input.userId.trim()) return false;
    const envelope: CliControlPolicyPodNotification = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      userId: input.userId.trim(),
      serverId: input.serverId.trim(),
    };
    return this.publishChannelMessage(
      db,
      CLI_CONTROL_POLICY_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ userId: input.userId, serverId: input.serverId, err }, 'Failed to publish CLI control policy push notify (non-fatal)'),
    );
  }

  /** Publish a compact cross-pod hint for live `daemon.claim_updated` transition on anonymous -> claimed nodes. */
  async publishClaimStatePush(
    db: QueryableDb | null | undefined,
    input: { serverId: string; userId: string; teamId?: string | null; nodeId?: string; serverName?: string },
  ): Promise<boolean> {
    if (!input.serverId.trim() || !input.userId.trim()) return false;
    const envelope: ClaimStatePushPodNotification = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      serverId: input.serverId.trim(),
      userId: input.userId.trim(),
      ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.serverName ? { serverName: input.serverName } : {}),
    };
    return this.publishChannelMessage(
      db,
      CLAIM_STATE_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ userId: input.userId, serverId: input.serverId, err }, 'Failed to publish claim state push notify (non-fatal)'),
    );
  }

  /** Publish a compact cross-pod hint for `supervisor_defaults.changed` live pushes. */
  async publishSupervisionDefaultsPush(
    db: QueryableDb | null | undefined,
    input: {
      userId: string;
      serverIds: string[];
      sourceServerId?: string;
      includeDeviceOverrideServers?: boolean;
      broadcastNonDeveloperModePref?: boolean;
      broadcastUiTreeBlocklistPref?: boolean;
      broadcastLocalPreviewBookmarksPref?: boolean;
    },
  ): Promise<boolean> {
    const serverIds = [...new Set(input.serverIds.filter((id) => typeof id === 'string' && id.trim().length > 0))];
    if (
      !input.userId.trim()
      || (serverIds.length === 0 && !input.broadcastNonDeveloperModePref && !input.broadcastUiTreeBlocklistPref && !input.broadcastLocalPreviewBookmarksPref)
    ) {
      return false;
    }
    const envelope: SupervisionDefaultsPushPodNotification = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      userId: input.userId.trim(),
      serverIds,
      ...(input.sourceServerId?.trim() ? { sourceServerId: input.sourceServerId.trim() } : {}),
      ...(input.includeDeviceOverrideServers ? { includeDeviceOverrideServers: true } : {}),
      ...(input.broadcastNonDeveloperModePref ? { broadcastNonDeveloperModePref: true } : {}),
      ...(input.broadcastUiTreeBlocklistPref ? { broadcastUiTreeBlocklistPref: true } : {}),
      ...(input.broadcastLocalPreviewBookmarksPref ? { broadcastLocalPreviewBookmarksPref: true } : {}),
    };
    return this.publishChannelMessage(
      db,
      SUPERVISION_DEFAULTS_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ userId: input.userId, err }, 'Failed to publish supervision defaults push notify (non-fatal)'),
    );
  }

  /** Publish a compact cross-pod hint for `cloud_doc.summary_request` (excerpt stays out of NOTIFY). */
  async publishCloudDocAutoSummaryDispatch(
    db: QueryableDb | null | undefined,
    input: {
      docId: string;
      userId: string;
      contentSha256: string;
      targetServerIds: string[];
      attempt?: number;
      allowManualOverride?: boolean;
      requireSummaryAck?: boolean;
      claimToken?: string;
      requestId?: string;
      queueTimeoutMs?: number;
    },
  ): Promise<boolean> {
    if (input.targetServerIds.length === 0) return false;
    const envelope: CloudDocAutoSummaryPodNotification = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      docId: input.docId,
      userId: input.userId,
      contentSha256: input.contentSha256,
      targetServerIds: [...new Set(input.targetServerIds.filter((id) => typeof id === 'string' && id.trim().length > 0))],
      ...(typeof input.attempt === 'number' && input.attempt > 0 ? { attempt: input.attempt } : {}),
      ...(input.allowManualOverride ? { allowManualOverride: true } : {}),
      ...(input.requireSummaryAck ? { requireSummaryAck: true } : {}),
      ...(typeof input.claimToken === 'string' && input.claimToken.trim() ? { claimToken: input.claimToken.trim() } : {}),
      ...(typeof input.requestId === 'string' && input.requestId.trim() ? { requestId: input.requestId.trim() } : {}),
      ...(typeof input.queueTimeoutMs === 'number' && Number.isFinite(input.queueTimeoutMs) && input.queueTimeoutMs > 0
        ? { queueTimeoutMs: Math.floor(input.queueTimeoutMs) }
        : {}),
    };
    if (envelope.targetServerIds.length === 0) return false;
    return this.publishChannelMessage(
      db,
      CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ docId: input.docId, err }, 'Failed to publish cloud doc auto-summary notify (non-fatal)'),
    );
  }

  /** Publish an accept/reject ACK for a correlated cross-pod `cloud_doc.summary_request`. */
  async publishCloudDocAutoSummaryAck(
    db: QueryableDb | null | undefined,
    input: Omit<CloudDocAutoSummaryPodAck, 'originPodId' | 'ts'>,
  ): Promise<boolean> {
    if (!input.requestId) return false;
    const envelope: CloudDocAutoSummaryPodAck = {
      requestId: input.requestId,
      originPodId: this.getPodId(),
      ts: this.getNow(),
      status: input.status,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.serverId ? { serverId: input.serverId } : {}),
    };
    return this.publishChannelMessage(db, CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL, envelope);
  }

  /** Dispatch cross-pod and wait up to `timeoutMs` for a correlated remote pod ACK (returns null if no ACK arrives). */
  async publishAndAwaitCloudDocAutoSummaryDispatch(
    db: QueryableDb | null | undefined,
    input: {
      docId: string;
      userId: string;
      contentSha256: string;
      targetServerIds: string[];
      attempt?: number;
      allowManualOverride?: boolean;
      requireSummaryAck?: boolean;
      claimToken?: string;
      queueTimeoutMs?: number;
    },
    timeoutMs = 1_500,
  ): Promise<{ published: boolean; ack: CloudDocAutoSummaryPodAck | null }> {
    const requestId = randomUUID();
    const ackPromise = new Promise<CloudDocAutoSummaryPodAck | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCloudDocSummaryAcks.delete(requestId);
        resolve(null);
      }, Math.max(50, timeoutMs));
      timer.unref?.();
      this.pendingCloudDocSummaryAcks.set(requestId, { resolve, timer });
    });

    const published = await this.publishCloudDocAutoSummaryDispatch(db, { ...input, requestId });
    if (!published) {
      const waiter = this.pendingCloudDocSummaryAcks.get(requestId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pendingCloudDocSummaryAcks.delete(requestId);
        waiter.resolve(null);
      }
      return { published: false, ack: null };
    }
    const ack = await ackPromise;
    return { published: true, ack };
  }

  handleCloudDocAutoSummaryAckPayload(raw: string): boolean {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<CloudDocAutoSummaryPodAck>;
    if (
      typeof candidate.requestId !== 'string'
      || candidate.requestId.length === 0
      || (candidate.status !== 'accepted' && candidate.status !== 'rejected' && candidate.status !== 'uncertain')
    ) {
      return false;
    }
    const waiter = this.pendingCloudDocSummaryAcks.get(candidate.requestId);
    if (!waiter) return false;
    clearTimeout(waiter.timer);
    this.pendingCloudDocSummaryAcks.delete(candidate.requestId);
    waiter.resolve({
      requestId: candidate.requestId,
      originPodId: typeof candidate.originPodId === 'string' ? candidate.originPodId : '',
      ts: typeof candidate.ts === 'number' ? candidate.ts : this.getNow(),
      status: candidate.status,
      ...(candidate.reason ? { reason: candidate.reason } : {}),
      ...(candidate.serverId ? { serverId: candidate.serverId } : {}),
    });
    return true;
  }

  async handleSharedContextRuntimeConfigPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<RuntimeConfigPushPodNotification>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.userId !== 'string'
      || candidate.userId.length === 0
      || !Array.isArray(candidate.serverIds)
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    const handler = this.deliverRuntimeConfigPush ?? defaultRuntimeConfigPushHandler;
    if (!db || !handler) return false;
    const serverIds = candidate.serverIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    if (serverIds.length === 0) return false;
    await handler(
      db,
      { originPodId: candidate.originPodId, ts: candidate.ts, userId: candidate.userId, serverIds },
      this.findBridge,
    );
    return true;
  }

  async handleCliControlPolicyPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<CliControlPolicyPodNotification>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.userId !== 'string'
      || candidate.userId.length === 0
      || typeof candidate.serverId !== 'string'
      || candidate.serverId.length === 0
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    if (db) {
      invalidateMachineAdmissionCache(db, {
        serverId: candidate.serverId,
        userId: candidate.userId,
        reason: 'cli_control',
      });
    }
    const handler = this.deliverCliControlPolicyPush ?? defaultCliControlPolicyPushHandler;
    if (!db || !handler) return false;
    await handler(
      db,
      { originPodId: candidate.originPodId, ts: candidate.ts, userId: candidate.userId, serverId: candidate.serverId },
      this.findBridge,
    );
    return true;
  }

  async handleClaimStatePayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<ClaimStatePushPodNotification>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.userId !== 'string'
      || candidate.userId.length === 0
      || typeof candidate.serverId !== 'string'
      || candidate.serverId.length === 0
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    const handler = defaultClaimStatePushHandler;
    if (!db || !handler) return false;
    await handler(
      db,
      {
        originPodId: candidate.originPodId,
        ts: candidate.ts,
        serverId: candidate.serverId,
        userId: candidate.userId,
        ...(candidate.teamId !== undefined ? { teamId: candidate.teamId } : {}),
        ...(typeof candidate.nodeId === 'string' ? { nodeId: candidate.nodeId } : {}),
        ...(typeof candidate.serverName === 'string' ? { serverName: candidate.serverName } : {}),
      },
      this.findBridge,
    );
    return true;
  }

  async handleSupervisionDefaultsPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<SupervisionDefaultsPushPodNotification>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.userId !== 'string'
      || candidate.userId.length === 0
      || !Array.isArray(candidate.serverIds)
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    const handler = defaultSupervisionDefaultsPushHandler;
    if (!db || !handler) return false;
    const serverIds = candidate.serverIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    if (
      serverIds.length === 0
      && candidate.broadcastNonDeveloperModePref !== true
      && candidate.broadcastUiTreeBlocklistPref !== true
      && candidate.broadcastLocalPreviewBookmarksPref !== true
    ) return false;
    await handler(
      db,
      {
        originPodId: candidate.originPodId,
        ts: candidate.ts,
        userId: candidate.userId,
        serverIds,
        ...(typeof candidate.sourceServerId === 'string' && candidate.sourceServerId.trim()
          ? { sourceServerId: candidate.sourceServerId.trim() }
          : {}),
        ...(candidate.includeDeviceOverrideServers === true
          ? { includeDeviceOverrideServers: true }
          : {}),
        ...(candidate.broadcastNonDeveloperModePref === true
          ? { broadcastNonDeveloperModePref: true }
          : {}),
        ...(candidate.broadcastUiTreeBlocklistPref === true
          ? { broadcastUiTreeBlocklistPref: true }
          : {}),
        ...(candidate.broadcastLocalPreviewBookmarksPref === true
          ? { broadcastLocalPreviewBookmarksPref: true }
          : {}),
      },
      this.findBridge,
    );
    return true;
  }

  async handleCloudDocAutoSummaryPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<CloudDocAutoSummaryPodNotification>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.docId !== 'string'
      || candidate.docId.length === 0
      || typeof candidate.userId !== 'string'
      || candidate.userId.length === 0
      || typeof candidate.contentSha256 !== 'string'
      || candidate.contentSha256.length === 0
      || !Array.isArray(candidate.targetServerIds)
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    const handler = this.deliverCloudDocAutoSummary ?? defaultCloudDocAutoSummaryHandler;
    if (!db || !handler) return false;
    const targetServerIds = candidate.targetServerIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    if (targetServerIds.length === 0) return false;
    await handler(
      db,
      {
        originPodId: candidate.originPodId,
        ts: candidate.ts,
        docId: candidate.docId,
        userId: candidate.userId,
        contentSha256: candidate.contentSha256,
        targetServerIds,
        ...(typeof candidate.attempt === 'number' && Number.isFinite(candidate.attempt) && candidate.attempt > 0
          ? { attempt: Math.floor(candidate.attempt) }
          : {}),
        ...(candidate.allowManualOverride === true ? { allowManualOverride: true } : {}),
        ...(candidate.requireSummaryAck === true ? { requireSummaryAck: true } : {}),
        ...(typeof candidate.claimToken === 'string' && candidate.claimToken.trim().length > 0
          ? { claimToken: candidate.claimToken.trim() }
          : {}),
        ...(typeof candidate.requestId === 'string' && candidate.requestId.trim().length > 0
          ? { requestId: candidate.requestId.trim() }
          : {}),
        ...(typeof candidate.queueTimeoutMs === 'number' && Number.isFinite(candidate.queueTimeoutMs) && candidate.queueTimeoutMs > 0
          ? { queueTimeoutMs: Math.floor(candidate.queueTimeoutMs) }
          : {}),
      },
      this.findBridge,
      {
        rebalancer: this,
        now: this.getNow,
      },
    );
    return true;
  }

  /** Publish a compact cross-pod wake hint for an eligible private collab message (< 8 KiB). */
  async publishCollabNotify(
    db: QueryableDb | null | undefined,
    input: { messageId: string; toServerId: string },
  ): Promise<boolean> {
    if (!input.messageId || !input.toServerId) return false;
    const envelope: CollabPgNotifyPayload = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      messageId: input.messageId,
      toServerId: input.toServerId,
    };
    return this.publishChannelMessage(
      db,
      CROSS_SERVER_COLLAB_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ messageId: input.messageId, err }, 'Failed to publish cross-server collab notify'),
    );
  }

  async handleCollabNotifyPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<CollabPgNotifyPayload>;
    if (
      typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.messageId !== 'string'
      || candidate.messageId.length === 0
      || candidate.messageId.length > COLLAB_LIMITS.MAX_ID_CHARS
      || typeof candidate.toServerId !== 'string'
      || candidate.toServerId.length === 0
      || candidate.toServerId.length > COLLAB_LIMITS.MAX_SERVER_CHARS
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    const handler = defaultCollabNotifyHandler;
    if (!db || !handler) return false;
    await handler(db, {
      originPodId: candidate.originPodId,
      ts: candidate.ts,
      messageId: candidate.messageId,
      toServerId: candidate.toServerId,
    });
    return true;
  }

  /** Publish a compact cross-pod wake hint for quick-collab deliver/outbound/mirror_reply/agents_updated/thread_closed (< 8 KiB). */
  async publishQuickCollabNotify(
    db: QueryableDb | null | undefined,
    input: {
      kind: QuickCollabNotifyKind;
      messageId: string;
      serverId: string;
      correlationId?: string;
      threadId?: string;
      hostSessionKey?: string;
      count?: number;
      closedBy?: string | null;
      closedReason?: string | null;
      voteId?: string;
      approvalId?: string;
    },
  ): Promise<boolean> {
    if (!input.messageId || !input.serverId) return false;
    const envelope = {
      originPodId: this.getPodId(),
      ts: this.getNow(),
      kind: input.kind,
      messageId: input.messageId,
      serverId: input.serverId,
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.hostSessionKey ? { hostSessionKey: input.hostSessionKey } : {}),
      ...(typeof input.count === 'number' ? { count: input.count } : {}),
      ...(input.closedBy ? { closedBy: input.closedBy } : {}),
      ...(input.closedReason ? { closedReason: input.closedReason } : {}),
      ...(input.voteId ? { voteId: input.voteId } : {}),
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    };
    return this.publishChannelMessage(
      db,
      QUICK_COLLAB_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ messageId: input.messageId, kind: input.kind, err }, 'Failed to publish quick-collab notify'),
    );
  }

  async handleQuickCollabNotifyPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Record<string, unknown>;
    const validKind = candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.DELIVER
      || candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.OUTBOUND
      || candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.MIRROR_REPLY
      || candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.AGENTS_UPDATED
      || candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.THREAD_CLOSED
      || candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.VOTE_UPDATED
      || candidate.kind === QUICK_COLLAB_NOTIFY_KINDS.ADD_APPROVAL_UPDATED;
    if (
      !validKind
      || typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.messageId !== 'string'
      || candidate.messageId.length === 0
      || candidate.messageId.length > COLLAB_LIMITS.MAX_ID_CHARS
      || typeof candidate.serverId !== 'string'
      || candidate.serverId.length === 0
      || candidate.serverId.length > COLLAB_LIMITS.MAX_SERVER_CHARS
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    const db = this.fullDb;
    const handler = defaultQuickCollabNotifyHandler;
    if (!db || !handler) return false;
    await handler(db, {
      originPodId: candidate.originPodId,
      ts: candidate.ts,
      kind: candidate.kind as QuickCollabNotifyKind,
      messageId: candidate.messageId,
      serverId: candidate.serverId,
      ...(typeof candidate.correlationId === 'string' && candidate.correlationId.length <= COLLAB_LIMITS.MAX_ID_CHARS
        ? { correlationId: candidate.correlationId }
        : {}),
      ...(typeof candidate.threadId === 'string' && candidate.threadId.length <= COLLAB_LIMITS.MAX_ID_CHARS
        ? { threadId: candidate.threadId }
        : {}),
      ...(typeof candidate.hostSessionKey === 'string' && candidate.hostSessionKey.length <= COLLAB_LIMITS.MAX_SESSION_CHARS
        ? { hostSessionKey: candidate.hostSessionKey }
        : {}),
      ...(typeof candidate.count === 'number' && Number.isFinite(candidate.count) && candidate.count >= 0
        ? { count: Math.floor(candidate.count) }
        : {}),
      ...(typeof candidate.closedBy === 'string' && candidate.closedBy.length <= COLLAB_LIMITS.MAX_ID_CHARS
        ? { closedBy: candidate.closedBy }
        : {}),
      ...(typeof candidate.closedReason === 'string' && candidate.closedReason.length <= 256
        ? { closedReason: candidate.closedReason }
        : {}),
      ...(typeof candidate.voteId === 'string' && candidate.voteId.length <= COLLAB_LIMITS.MAX_ID_CHARS
        ? { voteId: candidate.voteId }
        : {}),
      ...(typeof candidate.approvalId === 'string' && candidate.approvalId.length <= COLLAB_LIMITS.MAX_ID_CHARS
        ? { approvalId: candidate.approvalId }
        : {}),
    });
    return true;
  }

  /** Publish a compact cross-pod collab RPC request or completion notice (< 8 KiB). */
  async publishCollabRpcNotify(
    db: QueryableDb | null | undefined,
    input: { kind: 'req' | 'res'; requestId: string; targetServerId?: string },
  ): Promise<boolean> {
    if (!input.requestId) return false;
    const envelope: CollabRpcNotifyPayload = {
      kind: input.kind,
      originPodId: this.getPodId(),
      ts: this.getNow(),
      requestId: input.requestId,
      ...(input.targetServerId ? { targetServerId: input.targetServerId } : {}),
    };
    return this.publishChannelMessage(
      db,
      CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL,
      envelope,
      (err) => logger.debug({ requestId: input.requestId, err }, 'Failed to publish cross-server collab RPC notify'),
    );
  }

  /** Register a bounded waiter for a cross-pod collab RPC completion notification. */
  registerCollabRpcWaiter(requestId: string, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingCollabRpcWaiters.get(requestId)?.timer === timer) {
          this.pendingCollabRpcWaiters.delete(requestId);
        }
        resolve(false);
      }, Math.max(20, timeoutMs));
      timer.unref?.();
      this.pendingCollabRpcWaiters.set(requestId, { resolve, timer });
    });
  }

  cancelCollabRpcWaiter(requestId: string): void {
    const waiter = this.pendingCollabRpcWaiters.get(requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pendingCollabRpcWaiters.delete(requestId);
    waiter.resolve(false);
  }

  async handleCollabRpcPayload(raw: string): Promise<boolean> {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const candidate = parsed as Partial<CollabRpcNotifyPayload>;
    if (
      (candidate.kind !== 'req' && candidate.kind !== 'res')
      || typeof candidate.originPodId !== 'string'
      || candidate.originPodId.length === 0
      || candidate.originPodId === this.getPodId()
      || typeof candidate.ts !== 'number'
      || !Number.isFinite(candidate.ts)
      || typeof candidate.requestId !== 'string'
      || candidate.requestId.length === 0
      || candidate.requestId.length > COLLAB_LIMITS.MAX_ID_CHARS
    ) {
      return false;
    }
    if (this.getNow() - candidate.ts > Math.max(this.maxEventAgeMs, 5 * 60_000)) {
      return false;
    }
    if (candidate.kind === 'res') {
      const waiter = this.pendingCollabRpcWaiters.get(candidate.requestId);
      if (!waiter) return false;
      clearTimeout(waiter.timer);
      this.pendingCollabRpcWaiters.delete(candidate.requestId);
      waiter.resolve(true);
      return true;
    }
    if (typeof candidate.targetServerId !== 'string' || candidate.targetServerId.length === 0) {
      return false;
    }
    const db = this.fullDb;
    const handler = defaultCollabRpcHandler;
    if (!db || !handler) return false;
    await handler(db, {
      kind: 'req',
      originPodId: candidate.originPodId,
      ts: candidate.ts,
      requestId: candidate.requestId,
      targetServerId: candidate.targetServerId,
    });
    return true;
  }

  private stopReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async createClient(connectionString: string): Promise<PgListenerClient> {
    if (this.pgClientFactory) {
      return this.pgClientFactory(connectionString);
    }
    const pgModule = await import('pg');
    const driver = (pgModule as unknown as {
      default?: { Client: new (opts: { connectionString: string }) => PgListenerClient };
      Client?: new (opts: { connectionString: string }) => PgListenerClient;
    }).default ?? (pgModule as unknown as {
      Client: new (opts: { connectionString: string }) => PgListenerClient;
    });
    return new driver.Client!({ connectionString });
  }

  private retireClient(client: PgListenerClient | null): Promise<void> {
    if (!client) return Promise.resolve();
    if (this.listenerClient === client) {
      this.listenerClient = null;
      this.pgListening = false;
    }
    if (this.retiredClients.has(client)) return Promise.resolve();
    this.retiredClients.add(client);
    try {
      return Promise.resolve(client.end()).then(() => undefined, () => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  private isActiveClient(gen: number, client: PgListenerClient): boolean {
    return this.running && gen === this.startGeneration && this.listenerClient === client;
  }

  private async safeInvokeCallback(
    fn: (() => Promise<void> | void) | undefined,
    label: string,
  ): Promise<void> {
    if (!fn) return;
    try {
      await fn();
    } catch (err) {
      logger.debug({ err }, label);
    }
  }

  private stopClusterBusTracked(bus: ClusterPubSubBus): Promise<void> {
    const existingStop = this.busStopInFlight.get(bus);
    if (existingStop) return existingStop;
    const stopPromise = this.safeInvokeCallback(() => bus.stop?.(), 'ClusterPubSubBus stop error during cleanup')
      .finally(() => {
        if (this.busStopInFlight.get(bus) === stopPromise) {
          this.busStopInFlight.delete(bus);
        }
      });
    this.busStopInFlight.set(bus, stopPromise);
    return stopPromise;
  }

  private isBusOwnedByNewerGeneration(bus: ClusterPubSubBus, gen: number): boolean {
    if (this.activeClusterBus === bus && this.activeClusterBusGen !== null && this.activeClusterBusGen > gen) {
      return true;
    }
    for (const [pendingGen, pendingBus] of this.pendingClusterBusStarts.entries()) {
      if (pendingBus === bus && pendingGen > gen) {
        return true;
      }
    }
    return false;
  }

  private async connectClusterBus(gen: number, bus: ClusterPubSubBus): Promise<void> {
    this.pendingClusterBusStarts.set(gen, bus);
    const unsubscribers: Array<() => Promise<void> | void> = [];
    const cleanup = async () => {
      for (const unsub of unsubscribers) {
        await this.safeInvokeCallback(unsub, 'ClusterPubSubBus unsubscribe error during cleanup');
      }
      if (!this.isBusOwnedByNewerGeneration(bus, gen)) {
        await this.stopClusterBusTracked(bus);
      }
    };
    try {
      while (this.busStopInFlight.has(bus)) {
        await this.busStopInFlight.get(bus);
        if (!this.running || gen !== this.startGeneration) {
          return;
        }
      }
      await bus.start?.(this.getPodId());
      if (!this.running || gen !== this.startGeneration) {
        await cleanup();
        return;
      }
      for (const channel of REBALANCER_NOTIFY_CHANNELS) {
        if (!this.running || gen !== this.startGeneration) {
          await cleanup();
          return;
        }
        const unsub = await bus.subscribe(channel, (payload) => {
          if (!this.running || gen !== this.startGeneration || this.activeClusterBusGen !== gen) return;
          this.dispatchChannelNotification(channel, payload, 'ClusterPubSubBus');
        });
        unsubscribers.push(unsub);
      }
      if (!this.running || gen !== this.startGeneration) {
        await cleanup();
        return;
      }
      this.activeClusterBus = bus;
      this.activeClusterBusGen = gen;
      this.busUnsubscribers = unsubscribers;
      this.clusterBusListening = true;
      this.reconnectAttempts = 0;
      invalidateMachineAdmissionCache(this.fullDb, { all: true, reason: 'reconnect' });
      setMachineAdmissionCacheListenerHealth(this.fullDb, { required: true, healthy: true });
    } catch (err) {
      if (this.fullDb) setMachineAdmissionCacheListenerHealth(this.fullDb, { required: true, healthy: false });
      await cleanup();
      if (!this.running || gen !== this.startGeneration) {
        return;
      }
      logger.warn({ err }, 'Daemon rebalance ClusterPubSubBus setup failed — scheduling bounded retry');
      this.scheduleClusterBusReconnect(gen, bus);
    } finally {
      if (this.pendingClusterBusStarts.get(gen) === bus) {
        this.pendingClusterBusStarts.delete(gen);
      }
    }
  }

  private async teardownClusterBus(): Promise<void> {
    const bus = this.activeClusterBus;
    const prevGen = this.activeClusterBusGen ?? 0;
    const unsubscribers = this.busUnsubscribers;
    this.activeClusterBus = null;
    this.activeClusterBusGen = null;
    this.busUnsubscribers = [];
    this.clusterBusListening = false;
    for (const unsub of unsubscribers) {
      await this.safeInvokeCallback(unsub, 'ClusterPubSubBus unsubscribe error during teardown');
    }
    if (bus && !this.isBusOwnedByNewerGeneration(bus, prevGen)) {
      await this.stopClusterBusTracked(bus);
    }
  }

  private dispatchChannelNotification(
    channel: string | undefined,
    payload: string | undefined,
    sourceLabel: string,
  ): void {
    if (channel === MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL) {
      if (typeof payload !== 'string' || payload.length === 0 || Buffer.byteLength(payload, 'utf8') > 65_536) {
        invalidateMachineAdmissionCache((this.fullDb ?? this.db) as Database | null, { all: true, reason: 'malformed_notify' });
        return;
      }
      handleMachineAdmissionCacheNotifyPayload((this.fullDb ?? this.db) as Database | null, payload, this.getPodId());
      return;
    }
    if (typeof payload !== 'string' || payload.length === 0 || Buffer.byteLength(payload, 'utf8') > 65_536) {
      return;
    }
    if (channel === DAEMON_REBALANCE_NOTIFY_CHANNEL) {
      this.handleNotificationPayload(payload);
    } else if (channel === MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL) {
      void this.handleMachineStopExecutionPayload(payload).catch((err) => {
        logger.warn({ err }, `Machine execution stop ${sourceLabel} dispatch failed`);
      });
    } else if (channel === SHARED_CONTEXT_ACL_NOTIFY_CHANNEL) {
      void this.handleSharedContextAclPayload(payload).catch((err) => {
        logger.warn({ err }, `Shared-context ACL invalidation ${sourceLabel} dispatch failed`);
      });
    } else if (channel === SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL) {
      void this.handleSharedContextRuntimeConfigPayload(payload).catch((err) => {
        logger.warn({ err }, `Shared-context runtime config cross-pod ${sourceLabel} dispatch failed`);
      });
    } else if (channel === CLI_CONTROL_POLICY_NOTIFY_CHANNEL) {
      void this.handleCliControlPolicyPayload(payload).catch((err) => {
        logger.warn({ err }, `CLI control policy cross-pod ${sourceLabel} dispatch failed`);
      });
    } else if (channel === CLAIM_STATE_NOTIFY_CHANNEL) {
      void this.handleClaimStatePayload(payload).catch((err) => {
        logger.warn({ err }, `Claim state cross-pod ${sourceLabel} dispatch failed`);
      });
    } else if (channel === SUPERVISION_DEFAULTS_NOTIFY_CHANNEL) {
      void this.handleSupervisionDefaultsPayload(payload).catch((err) => {
        logger.warn({ err }, `Supervision defaults cross-pod ${sourceLabel} dispatch failed`);
      });
    } else if (channel === CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL) {
      void this.handleCloudDocAutoSummaryPayload(payload).catch((err) => {
        logger.warn({ err }, `Cloud doc auto-summary cross-pod ${sourceLabel} dispatch failed`);
      });
    } else if (channel === CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL) {
      this.handleCloudDocAutoSummaryAckPayload(payload);
    } else if (channel === CROSS_SERVER_COLLAB_NOTIFY_CHANNEL) {
      void this.handleCollabNotifyPayload(payload).catch((err) => {
        logger.warn({ err }, `Cross-server collab ${sourceLabel} dispatch failed`);
      });
    } else if (channel === CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL) {
      void this.handleCollabRpcPayload(payload).catch((err) => {
        logger.warn({ err }, `Cross-server collab RPC ${sourceLabel} dispatch failed`);
      });
    } else if (channel === QUICK_COLLAB_NOTIFY_CHANNEL) {
      void this.handleQuickCollabNotifyPayload(payload).catch((err) => {
        logger.warn({ err }, `Quick-collab ${sourceLabel} dispatch failed`);
      });
    }
  }

  private async connectPgListener(gen: number): Promise<void> {
    if (!this.running || gen !== this.startGeneration || !isPostgresUrl(this.connectionString)) {
      return;
    }
    let client: PgListenerClient | null = null;
    try {
      client = await this.createClient(this.connectionString);
      if (!this.running || gen !== this.startGeneration) {
        await this.retireClient(client);
        return;
      }
      this.listenerClient = client;

      client.on('notification', (msg: { channel?: string; payload?: string }) => {
        if (!client || !this.isActiveClient(gen, client)) return;
        this.dispatchChannelNotification(msg.channel, msg.payload, 'PG NOTIFY');
      });

      const onDisconnect = () => {
        if (!client) return;
        const wasCurrent = this.isActiveClient(gen, client);
        void this.retireClient(client);
        if (wasCurrent) {
          setMachineAdmissionCacheListenerHealth(this.fullDb, { required: true, healthy: false });
          this.schedulePgReconnect(gen);
        }
      };

      client.on('error', (err: unknown) => {
        logger.warn({ err }, 'Daemon rebalance PG LISTEN connection error');
        onDisconnect();
      });
      client.on('end', () => {
        onDisconnect();
      });

      await withTimeout(
        client.connect(),
        this.connectTimeoutMs,
        'daemon_rebalance_pg_connect_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${DAEMON_REBALANCE_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'daemon_rebalance_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${SHARED_CONTEXT_ACL_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'shared_context_acl_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${SHARED_CONTEXT_RUNTIME_CONFIG_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'shared_context_runtime_config_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${CLI_CONTROL_POLICY_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'cli_control_policy_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${CLAIM_STATE_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'claim_state_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${SUPERVISION_DEFAULTS_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'supervision_defaults_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${CLOUD_DOC_AUTO_SUMMARY_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'cloud_doc_auto_summary_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${CLOUD_DOC_AUTO_SUMMARY_ACK_CHANNEL}`),
        this.listenTimeoutMs,
        'cloud_doc_auto_summary_ack_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${MACHINE_STOP_EXECUTION_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'machine_stop_execution_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${MACHINE_ADMISSION_CACHE_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'machine_admission_cache_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${CROSS_SERVER_COLLAB_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'cross_server_collab_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${CROSS_SERVER_COLLAB_RPC_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'cross_server_collab_rpc_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      await withTimeout(
        client.query(`LISTEN ${QUICK_COLLAB_NOTIFY_CHANNEL}`),
        this.listenTimeoutMs,
        'quick_collab_pg_listen_timeout',
      );
      if (!this.isActiveClient(gen, client)) {
        await this.retireClient(client);
        return;
      }

      this.pgListening = true;
      this.reconnectAttempts = 0;
      invalidateMachineAdmissionCache(this.fullDb, { all: true, reason: 'reconnect' });
      setMachineAdmissionCacheListenerHealth(this.fullDb, { required: true, healthy: true });
      void this.wakeSharedContextAclRecovery();
    } catch (err) {
      if (this.fullDb) setMachineAdmissionCacheListenerHealth(this.fullDb, { required: true, healthy: false });
      await this.retireClient(client);
      if (!this.running || gen !== this.startGeneration) {
        return;
      }
      logger.warn({ err }, 'Daemon rebalance PG LISTEN setup failed — retrying');
      this.schedulePgReconnect(gen);
    }
  }

  private scheduleClusterBusReconnect(gen: number, bus: ClusterPubSubBus): void {
    const maxRetries = 5;
    if (!this.running || gen !== this.startGeneration || this.reconnectAttempts >= maxRetries) {
      return;
    }
    if (this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || gen !== this.startGeneration) return;
      void this.connectClusterBus(gen, bus);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private schedulePgReconnect(gen: number): void {
    if (!this.running || gen !== this.startGeneration || !isPostgresUrl(this.connectionString)) {
      return;
    }
    if (this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectPgListener(gen);
    }, delay);
    this.reconnectTimer.unref?.();
  }
}

export const daemonPodRebalancer = new DaemonPodRebalancer();
setMachineAdmissionCacheNotifier((db, scope) => daemonPodRebalancer.publishMachineAdmissionCacheInvalidation(db, scope, { clusterBusOnly: true }));
