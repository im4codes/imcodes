import { COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1 } from '../../shared/cross-server-collab.js';
import { CRON_CONTROL_CAPABILITY_V3, CRON_DELIVERY_LEDGER_CAPABILITY_V2, CRON_EXACT_SEND_CAPABILITY_V1, CRON_MANAGED_TARGET_ONLY_CAPABILITY_V1 } from '../../shared/cron-types.js';
import { R2_RELAY_CAPABILITY } from '../../shared/r2-relay.js';
import { SESSION_INCOGNITO_CAPABILITY, SESSION_INCOGNITO_SERVER_READY } from '../../shared/session-incognito-types.js';
import os from 'node:os';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { TimelineEvent } from './timeline-event.js';
import logger from '../util/logger.js';
import { getStartupDiagnosticsLog, STARTUP_DIAGNOSTIC_EVENT } from '../node/startup-diagnostics.js';
import { DAEMON_VERSION } from '../util/version.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION,
  DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL,
} from '../../shared/daemon-upgrade.js';
import {
  SHARED_CONTEXT_RUNTIME_BACKENDS,
  SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL,
} from '../../shared/shared-context-runtime-config.js';
import { setTransportRelaySend } from './transport-relay.js';
import { invalidateSharedMemoryAclForReconnect } from './shared-context-acl-state.js';
import {
  isDaemonCliControlNeedsRecovery,
  refreshDaemonCliControlState,
  resetDaemonCliControlState,
} from './cli-control-state.js';
import { cleanupTcpTunnelsForLink } from './tcp-tunnel-relay.js';
import { cleanupStagedTempFilesForLink } from './file-transfer-handler.js';
import { setProviderRegistryServerLink } from '../agent/provider-registry.js';
import { flushPendingSubSessionClosedNotices, setActiveServerLink } from './active-server-link.js';
import { flushPendingSubSessionPinSyncs } from './subsession-pin.js';
import { flushPendingAdvisoryCouncilSyncs } from './advisory-council-provision.js';
import { getDefaultAckOutbox } from './ack-outbox.js';
import { getDefaultUpgradeBlockedOutbox } from './upgrade-blocked-outbox.js';
import { getEmbeddingStatus } from '../context/embedding.js';
import type { EmbeddingStatus } from '../../shared/embedding-status.js';
import type { DiskUsage } from '../../shared/disk-usage.js';
import { getDiskUsage, refreshDiskUsage } from './disk-usage.js';
import { getMemoryShortRefHealth } from '../context/memory-short-ref.js';
import type { MemoryShortRefHealth } from '../../shared/memory-short-ref-health.js';
import { recordDaemonServerLinkStatus } from '../util/daemon-status.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { SESSION_GROUP_CLONE_CAPABILITY_V1 } from '../../shared/session-group-clone.js';
import {
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  isTurnAuthorityRefreshResponseMessage,
  type TurnAuthorityRefreshRequestMessage,
  type TurnAuthorityRefreshResponseMessage,
} from '../../shared/shared-machine-authority.js';
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
} from '../../shared/ask-answer.js';
import { EXECUTION_CLONE_CAPABILITY_V1 } from '../../shared/execution-clone.js';
import { GIT_REMOTE_CLONE_CAPABILITY_V1 } from '../../shared/git-remote-url.js';
import { SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1 } from '../../shared/session-identity-ws.js';
import {
  TIMELINE_HISTORY_CANCEL_CAPABILITY,
  TIMELINE_MESSAGES,
  TIMELINE_PROTOCOL_CAPABILITY,
  TIMELINE_PROTOCOL_REVISION,
  TIMELINE_RESPONSE_SOURCES,
  TIMELINE_RESPONSE_STATUS,
} from '../../shared/timeline-protocol.js';
import { TIMELINE_REQUEST_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import { TRANSPORT_MSG } from '../../shared/transport-events.js';
import {
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_SHARED_ACTOR_CAPABILITY,
} from '../../shared/transport/file-transfer.js';
import { FS_CONDITIONAL_WRITE_CAPABILITY_V1 } from '../../shared/office-engine.js';
import {
  DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_REQUIRED_CAPABILITIES,
  type DirectConnectivityRuntimeStatus,
} from '../../shared/direct-file-transfer.js';
import { MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY } from '../../shared/machine-direct-file-transfer-capabilities.js';
import { getDirectConnectivityRuntimeStatus, isDirectFileTransferAvailable } from './direct-file-transfer.js';
import { isLiveControlP2pAvailable, defaultDaemonLiveControlP2pManager } from './live-control-p2p.js';
import { LIVE_CONTROL_P2P_CAPABILITY } from '../../shared/live-control-p2p.js';
import {
  classifyServerSendPlane,
  recordServerLinkDataPlaneBackpressure,
  recordServerLinkDataPlaneStaleDropped,
  recordServerSend,
  stringifyForServerSend,
} from './latency-tracer.js';
import { getDaemonBuildInfo } from './build-info.js';
import { CLOCK_SYNC_FIELD } from '../../shared/clock-sync.js';
import { isDaemonAutoUpgradeDisabledByEnv } from '../../shared/daemon-upgrade.js';
import { isDaemonAutoUpgradeDisabledByConfigSync } from '../config.js';
import { daemonRemoteDesktopCapabilities, refreshDaemonRemoteDesktop } from './remote-desktop-registry.js';
import { incrementCounter } from '../util/metrics.js';
import { CoreLaneSocket, coreLaneWorkerEnabled, type CoreLaneConnectionToken } from './core-lane-socket.js';
import { CORE_LANE_STALL_RESTART_DEFAULT_MS } from '../../shared/core-lane-liveness.js';
import {
  TIMELINE_DELIVERY_METRICS,
  countableTimelineEventType,
} from '../../shared/timeline-delivery-telemetry.js';

interface SystemStats {
  cpu: number;
  memUsed: number;
  memTotal: number;
  load1: number;
  load5: number;
  load15: number;
  uptime: number;
  /** Embedding pipeline + server-fallback liveness for status-bar display.
   *  Carried in every heartbeat / daemon.stats so the UI tooltip never
   *  goes stale across reconnects. See `getEmbeddingStatus` for state
   *  semantics. */
  embedding: EmbeddingStatus;
  /** Mounted-filesystem capacity for the desktop status bar (mobile ignores it). */
  disks: DiskUsage[];
  /** Sticky memory-handle persistence failure, omitted while healthy. Rides the
   *  heartbeat because the counter and the daemon log both stay on the machine
   *  whose disk is usually what failed. */
  shortRefHealth?: MemoryShortRefHealth;
  /** Optional WebRTC addon state; distinct from ICE/network reachability. */
  directConnectivity: DirectConnectivityRuntimeStatus;
  /** Live automatic-upgrade opt-in status after checking env and config.yaml. */
  autoUpgradeEnabled: boolean;
}

/**
 * Execute the deterministic test-only main-thread block and write the
 * optional start/end marker. Kept separate from ServerLink so the causal
 * marker contract can be exercised without opening a real WebSocket.
 */
export function runCoreLaneTestBlock({
  blockMs,
  blockMarkerFile,
  pid = process.pid,
  logger: blockLogger = logger,
}: {
  blockMs: number;
  blockMarkerFile?: string;
  pid?: number;
  logger?: Pick<typeof logger, 'warn' | 'error'>;
}): { pid: number; blockMs: number; startedAt: number; endedAt: number } {
  const startedAt = Date.now();
  if (blockMarkerFile) {
    try {
      fs.writeFileSync(blockMarkerFile, JSON.stringify({ pid, blockMs, startedAt }), 'utf8');
    } catch (error) {
      blockLogger.error({ error, blockMarkerFile }, 'Core-lane test fault: unable to write block-start marker');
      throw error;
    }
  }
  blockLogger.warn({ blockMs }, 'Core-lane test fault: blocking daemon main thread');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(blockMs));
  const endedAt = Date.now();
  if (blockMarkerFile) {
    try {
      fs.writeFileSync(blockMarkerFile, JSON.stringify({ pid, blockMs, startedAt, endedAt }), 'utf8');
    } catch (error) {
      blockLogger.error({ error, blockMarkerFile }, 'Core-lane test fault: unable to write block-end marker');
      throw error;
    }
  }
  blockLogger.warn({ blockMs, elapsedMs: endedAt - startedAt }, 'Core-lane test fault: main thread unblocked');
  return { pid, blockMs, startedAt, endedAt };
}

/** Collect lightweight system stats for daemon.stats messages. */
function collectSystemStats(): SystemStats {
  const shortRefHealth = getMemoryShortRefHealth();
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const [load1, load5, load15] = os.loadavg();
  // CPU usage: approximate from load average vs CPU count
  const cpuCount = os.cpus().length;
  const cpu = Math.min(100, Math.round((load1 / cpuCount) * 100));
  return {
    cpu,
    memUsed: memTotal - memFree,
    memTotal,
    load1: +load1.toFixed(2),
    load5: +load5.toFixed(2),
    load15: +load15.toFixed(2),
    uptime: os.uptime(),
    embedding: getEmbeddingStatus(),
    disks: getDiskUsage(),
    directConnectivity: getDirectConnectivityRuntimeStatus(),
    autoUpgradeEnabled: !isDaemonAutoUpgradeDisabledByEnv() && !isDaemonAutoUpgradeDisabledByConfigSync(),
    ...(shortRefHealth ? { shortRefHealth } : {}),
  };
}

const HEARTBEAT_MS = 5_000;
const STATS_MS = 5_000; // daemon.stats update interval (separate from heartbeat)
const DEFAULT_DATA_PLANE_SEND_QUEUE_SOFT_CAP = 256;
// Never shift an already-accepted response: that previously forced users to
// refresh after a weak-link episode. New work above the count/byte ceiling is
// rejected with a request-scoped recoverable response instead.
const DEFAULT_DATA_PLANE_SEND_QUEUE_HARD_CAP = 16_384;
// Count cannot bound retained memory: one timeline response can approach 1 MiB.
// Keep both the daemon-owned queue and the WebSocket implementation's internal
// send buffer bounded. Control messages intentionally bypass these watermarks.
const DEFAULT_DATA_PLANE_SEND_QUEUE_MAX_BYTES = 64 * 1024 * 1024;
// Keep a bounded slice of the queue available for compact, request-scoped
// overload replies. Without a reserve, the first payloads can consume the
// whole byte budget and every later queue_full reply has nowhere safe to go.
const DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_BYTES = 8 * 1024 * 1024;
const DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_ITEMS = 1_024;
const DEFAULT_DATA_PLANE_WS_HIGH_WATER_BYTES = 8 * 1024 * 1024;
const DEFAULT_DATA_PLANE_WS_LOW_WATER_BYTES = 2 * 1024 * 1024;
const DATA_PLANE_DRAIN_RECHECK_MS = 25;
/**
 * Uplink congestion, measured as the heartbeat round trip (the server echoes
 * the heartbeat's send time on its ack, so the delay includes every queue in
 * the path: this daemon's socket buffer, the kernel, the network, the
 * server). The 8 MiB/2 MiB watermarks above assume a link that drains
 * megabytes per second; on a congested intercontinental path (observed
 * ~8 KB/s) they let minutes of bulk data sit in front of every heartbeat,
 * command.ack and session.state, so the link looks stale and messages look
 * unanswered. While congested, keep only a small slice of bulk data in the
 * socket so control frames reach the wire within seconds.
 */
const LINK_CONGESTION_ENTER_DELAY_MS = 3_000;
const LINK_CONGESTION_EXIT_DELAY_MS = 1_000;
const CONGESTED_DATA_PLANE_WS_HIGH_WATER_BYTES = 64 * 1024;
const CONGESTED_DATA_PLANE_WS_LOW_WATER_BYTES = 16 * 1024;
const MAX_TRACKED_UNACKED_HEARTBEATS = 64;
const DATA_PLANE_BACKPRESSURE_LOG_INTERVAL_MS = 5_000;
// Bumped from 30s → 24h. 30s was the same regression: a brief WS hiccup
// (Wi-Fi handoff, mobile background) silently expired the queued history /
// fs / models responses before the link came back, so the reconnect flush
// found an empty queue. With "drain peek-then-shift" (below) we no longer
// rely on stale GC for correctness — this is purely a memory-protection
// upper bound for catastrophic offline periods.
const DEFAULT_DATA_PLANE_SEND_STALE_MS = 24 * 60 * 60 * 1000;
let dataPlaneSendQueueSoftCap = DEFAULT_DATA_PLANE_SEND_QUEUE_SOFT_CAP;
let dataPlaneSendQueueHardCap = DEFAULT_DATA_PLANE_SEND_QUEUE_HARD_CAP;
let dataPlaneSendStaleMs = DEFAULT_DATA_PLANE_SEND_STALE_MS;
let dataPlaneSendQueueMaxBytes = DEFAULT_DATA_PLANE_SEND_QUEUE_MAX_BYTES;
let dataPlaneOverloadReserveBytes = DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_BYTES;
let dataPlaneOverloadReserveItems = DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_ITEMS;
let dataPlaneWsHighWaterBytes = DEFAULT_DATA_PLANE_WS_HIGH_WATER_BYTES;
let dataPlaneWsLowWaterBytes = DEFAULT_DATA_PLANE_WS_LOW_WATER_BYTES;

type DataPlaneSendQueueItem = {
  msg: unknown;
  msgType?: string;
  requestId?: string;
  connectionGeneration?: number;
  coreLaneToken?: CoreLaneConnectionToken;
  enqueuedAt: number;
  deadlineAt: number;
  estimatedBytes: number;
};
/**
 * Audit fix (94b9b837-822 / A6) — reconnect tuning.
 *
 * Previously `INITIAL_BACKOFF_MS=1_000`, `MAX_BACKOFF_MS=60_000`. A typical
 * `docker compose pull && up -d server` outage is 5-30 s — well below the
 * 60 s ceiling — but the daemon's exponential backoff (1s → 2s → 4s → 8s
 * → 16s → 32s → 60s) climbs past 30 s in five attempts, so when the
 * server came back the daemon could still be sitting in a 32-60 s wait.
 * That was the user-visible "等很久" reconnect symptom.
 *
 * Server-side `daemonConnectLimiter.check(daemon:${ip}, 5, 10_000)` in
 * `server/src/index.ts:322` allows 5 attempts per 10 s per IP, so a 500
 * ms initial / 5 s ceiling stays comfortably inside the budget while
 * cutting the worst-case "first attempt after server is back" delay
 * from 60 s to 5 s.
 */
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5_000;
/**
 * Audit fix (94b9b837-822 / A6) — explicit per-attempt connect timeout.
 *
 * `new WebSocket(url)` does not enforce a connect deadline; if the TCP
 * SYN never gets a SYN-ACK (server still pulling images, ingress
 * reconfiguring) the OS layer waits ~75 s on macOS or up to ~127 s on
 * Linux (`tcp_syn_retries=6`) before giving up. During that window
 * neither `error` nor `close` fires, so the backoff cursor doesn't
 * advance and the daemon looks frozen. The cap keeps the client
 * responsive without aborting genuinely slow handshakes.
 *
 * Raised 8s → 20s: on a heavily loaded host (e.g. big test suites on the
 * same box) the WS upgrade + the daemon dispatching its own `open` event can
 * legitimately take well over 8 s. The old 8 s cap fired mid-handshake and
 * turned local CPU pressure into a reconnect storm (each retry adds more
 * load). 20 s still bounds a truly hung SYN.
 */
const CONNECT_TIMEOUT_MS = 20_000;
/**
 * Audit fix (94b9b837-822 / A6) — ±20% jitter ratio on scheduled
 * reconnects. Without jitter, multiple daemons behind a single NAT or
 * the CI test cluster all retry on the same millisecond and trip the
 * server-side IP rate limiter together.
 */
const RECONNECT_JITTER_RATIO = 0.4;
const WATCHDOG_MS = 10_000;           // check connection health every 10s
// Lowered 120s → 30s (STOP-delivery fix). On a half-open/dead link the SERVER
// still believes the daemon is connected and keeps forwarding control commands
// (STOP, approvals, feedback) into a socket the daemon can no longer read — they
// are silently lost until this recycle reconnects. At 120s that was up to a
// 2-minute window where STOP "had no effect / no reaction" (front-end shows its
// optimistic flicker, the agent never receives it). Heartbeats run every 5s and
// a healthy server acks each one, so ~30s of total inbound silence (≈6 missed
// acks) reliably means a dead link. The event-loop-stall guard in
// getOpenSocketSilenceMs() still prevents this from false-reconnecting a healthy
// socket during the daemon's own load spikes (it reports 0 silence then).
const SILENT_CONNECTION_RECYCLE_MS = 30_000;
// Inbound application traffic is not a heartbeat proof. A half-open socket can
// continue delivering stale/non-ack frames while the server no longer receives
// our heartbeats, so bound the oldest outstanding heartbeat independently of
// `lastPong`/generic message silence. Keep this longer than one silence window
// to tolerate a transient missed ack while still recycling in bounded time.
const HEARTBEAT_ACK_TIMEOUT_MS = 60_000;
// Throttle for the dropped-timeline-event warning. The counter records every
// drop; the log line is a human-facing heartbeat so a flapping link is visible
// in daemon.log without one line per lost message.
const TIMELINE_DROP_LOG_THROTTLE_MS = 30_000;
// Event-loop stall guard. Under heavy local load the daemon's event loop can
// freeze for tens of seconds. The silence-based reconnects measure
// `now - lastPong`, which during a freeze blames the SERVER for the daemon's
// own inability to READ inbound frames — force-reconnecting then drops a
// healthy socket and the reconnect (TLS + auth + resubscribe) piles more load
// on the already-stalled box. A lightweight 1 s probe detects the freeze so the
// silence checks stand down until inbound can actually be read again.
const LOOP_PROBE_MS = 1_000;
const EVENT_LOOP_STALL_THRESHOLD_MS = 3_000; // probe overdue by >3 s ⇒ loop stalled

/**
 * Invoked (async, best-effort) after every successful RE-connect so the session
 * layer can re-broadcast authoritative per-session state that live control-plane
 * relays dropped while the link was down. Registered from daemon startup
 * (lifecycle) to avoid a server-link → session-manager import cycle.
 */
let serverLinkReconnectResyncHandler: (() => void) | null = null;
export function setServerLinkReconnectResyncHandler(handler: (() => void) | null): void {
  serverLinkReconnectResyncHandler = handler;
}
let serverLinkDisconnectSecurityHandler: (() => void) | null = null;
export function setServerLinkDisconnectSecurityHandler(handler: (() => void) | null): void {
  serverLinkDisconnectSecurityHandler = handler;
}
function clearServerLinkSecurity(reason: string): void {
  try {
    resetDaemonCliControlState();
  } catch (err) {
    logger.warn({ err, reason }, 'ServerLink: CLI control state reset failed');
  }
  try {
    invalidateSharedMemoryAclForReconnect();
  } catch (err) {
    logger.warn({ err, reason }, 'ServerLink: ACL state invalidation failed');
  }
  try {
    serverLinkDisconnectSecurityHandler?.();
  } catch (err) {
    logger.warn({ err, reason }, 'ServerLink: disconnect security cleanup failed');
  }
}
const DAEMON_STATIC_CAPABILITIES = [
  R2_RELAY_CAPABILITY,
  SESSION_GROUP_CLONE_CAPABILITY_V1,
  // Distinct from session-group-clone — gates the dedicated execution-clone
  // MCP send/destroy path (managed ephemeral clones). The two features version
  // and negotiate independently.
  EXECUTION_CLONE_CAPABILITY_V1,
  GIT_REMOTE_CLONE_CAPABILITY_V1,
  TIMELINE_PROTOCOL_CAPABILITY,
  TIMELINE_HISTORY_CANCEL_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_SHARED_ACTOR_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
  CRON_EXACT_SEND_CAPABILITY_V1,
  CRON_DELIVERY_LEDGER_CAPABILITY_V2,
  CRON_CONTROL_CAPABILITY_V3,
  CRON_MANAGED_TARGET_ONLY_CAPABILITY_V1,
  TURN_AUTHORITY_REVOKE_CAPABILITY_V1,
  COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1,
  FS_CONDITIONAL_WRITE_CAPABILITY_V1,
  SESSION_IDENTITY_CAPABILITY_PROJECT_SYNC_V1,
] as const;

export function directFileTransferDaemonCapabilities(available: boolean): readonly string[] {
  return available
    ? [...DIRECT_FILE_TRANSFER_REQUIRED_CAPABILITIES, DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY]
    : [];
}

/**
 * Whether `cap` is part of the daemon's static capability advertisement
 * (`DAEMON_STATIC_CAPABILITIES`). This is the single source of truth consulted
 * by the production stdio memory MCP server so the execution-clone send/destroy
 * gate reflects what the daemon actually advertises to the server instead of
 * defaulting to enabled. Dynamic (P2P-workflow) capabilities are NOT included
 * here — they are negotiated separately and not part of the static set.
 */
export function isDaemonCapabilityAdvertised(cap: string): boolean {
  return (DAEMON_STATIC_CAPABILITIES as readonly string[]).includes(cap);
}

export interface ServerLinkOpts {
  workerUrl: string;
  serverId: string;
  token: string;
  authorizedSessions?: string[];
  authorizedSessionsProvider?: () => string[];
}

export type MessageHandler = (msg: unknown) => void;
export type BinaryMessageHandler = (data: Buffer) => void;

async function toWebSocketBinaryBuffer(data: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data && typeof (data as Blob).arrayBuffer === 'function') {
    return Buffer.from(await (data as Blob).arrayBuffer());
  }
  return Buffer.from(data as ArrayBuffer);
}

function messageTypeOf(msg: unknown): string | undefined {
  return typeof (msg as { type?: unknown })?.type === 'string'
    ? (msg as { type: string }).type
    : undefined;
}

function requestIdOf(msg: unknown): string | undefined {
  return typeof (msg as { requestId?: unknown })?.requestId === 'string'
    ? (msg as { requestId: string }).requestId
    : undefined;
}

function dataPlaneMessageBytes(msg: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(msg), 'utf8');
  } catch {
    // Cyclic/unserializable data must never enter a retry queue forever.
    return Number.POSITIVE_INFINITY;
  }
}

function compactDataPlaneBackpressureResponse(msg: unknown): Record<string, unknown> | null {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const input = msg as Record<string, unknown>;
  const type = messageTypeOf(input);
  if (!type) return null;
  const requestId = requestIdOf(input);
  const common = {
    type,
    ...(requestId ? { requestId } : {}),
  };

  if (
    type === TIMELINE_MESSAGES.HISTORY
    || type === TIMELINE_MESSAGES.REPLAY
    || type === TIMELINE_MESSAGES.PAGE
    || type === TIMELINE_MESSAGES.DETAIL
  ) {
    return {
      ...common,
      ...(typeof input.sessionName === 'string' ? { sessionName: input.sessionName } : {}),
      ...(type === TIMELINE_MESSAGES.DETAIL && typeof input.detailId === 'string' ? { detailId: input.detailId } : {}),
      status: TIMELINE_RESPONSE_STATUS.ERROR,
      source: TIMELINE_RESPONSE_SOURCES.ERROR,
      errorReason: TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL,
      ...(type === TIMELINE_MESSAGES.DETAIL ? {} : { events: [] }),
      payloadTruncated: false,
      hasMore: false,
      recoverable: true,
    };
  }

  if (type.startsWith('fs.') || type === 'file.search_response') {
    return {
      ...common,
      ...(typeof input.path === 'string' ? { path: input.path } : {}),
      status: 'error',
      error: type === 'fs.read_response'
        ? FS_READ_ERROR_CODES.PREVIEW_WORKER_QUEUE_FULL
        : FS_GENERIC_ERROR_CODES.FS_LIST_WORKER_QUEUE_FULL,
      recoverable: true,
      ...(type === 'fs.git_status_response' ? { files: [] } : {}),
      ...(type === 'file.search_response' ? { results: [] } : {}),
    };
  }

  if (type === TRANSPORT_MSG.MODELS_RESPONSE) {
    return {
      ...common,
      ...(typeof input.agentType === 'string' ? { agentType: input.agentType } : {}),
      ...(typeof input.sessionName === 'string' ? { sessionName: input.sessionName } : {}),
      ...(typeof input.ccPreset === 'string' ? { ccPreset: input.ccPreset } : {}),
      models: [],
      error: TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL,
      recoverable: true,
    };
  }

  if (type === TRANSPORT_MSG.CHAT_HISTORY) {
    return {
      ...common,
      ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
      events: [],
      error: TIMELINE_REQUEST_ERROR_REASONS.QUEUE_FULL,
      recoverable: true,
    };
  }

  return null;
}

function isCoreLaneQueueFullError(error: unknown): boolean {
  return error instanceof Error
    && /^core lane (?:normal|priority) queue is full$/.test(error.message);
}

export function __setServerLinkDataPlaneQueueConfigForTests(options: {
  softCap?: number;
  hardCap?: number;
  staleMs?: number;
  maxBytes?: number;
  overloadReserveBytes?: number;
  overloadReserveItems?: number;
  wsHighWaterBytes?: number;
  wsLowWaterBytes?: number;
} | null): void {
  if (!options) {
    dataPlaneSendQueueSoftCap = DEFAULT_DATA_PLANE_SEND_QUEUE_SOFT_CAP;
    dataPlaneSendQueueHardCap = DEFAULT_DATA_PLANE_SEND_QUEUE_HARD_CAP;
    dataPlaneSendStaleMs = DEFAULT_DATA_PLANE_SEND_STALE_MS;
    dataPlaneSendQueueMaxBytes = DEFAULT_DATA_PLANE_SEND_QUEUE_MAX_BYTES;
    dataPlaneOverloadReserveBytes = DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_BYTES;
    dataPlaneOverloadReserveItems = DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_ITEMS;
    dataPlaneWsHighWaterBytes = DEFAULT_DATA_PLANE_WS_HIGH_WATER_BYTES;
    dataPlaneWsLowWaterBytes = DEFAULT_DATA_PLANE_WS_LOW_WATER_BYTES;
    return;
  }
  dataPlaneSendQueueSoftCap = Math.max(0, Math.trunc(options.softCap ?? DEFAULT_DATA_PLANE_SEND_QUEUE_SOFT_CAP));
  dataPlaneSendQueueHardCap = Math.max(
    Math.max(1, dataPlaneSendQueueSoftCap),
    Math.trunc(options.hardCap ?? DEFAULT_DATA_PLANE_SEND_QUEUE_HARD_CAP),
  );
  dataPlaneSendStaleMs = Math.max(0, Math.trunc(options.staleMs ?? DEFAULT_DATA_PLANE_SEND_STALE_MS));
  dataPlaneSendQueueMaxBytes = Math.max(1, Math.trunc(options.maxBytes ?? DEFAULT_DATA_PLANE_SEND_QUEUE_MAX_BYTES));
  dataPlaneOverloadReserveBytes = Math.max(0, Math.min(
    dataPlaneSendQueueMaxBytes - 1,
    Math.trunc(options.overloadReserveBytes
      ?? Math.min(DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_BYTES, Math.floor(dataPlaneSendQueueMaxBytes / 4))),
  ));
  dataPlaneOverloadReserveItems = Math.max(0, Math.min(
    dataPlaneSendQueueHardCap - 1,
    Math.trunc(options.overloadReserveItems
      ?? Math.min(DEFAULT_DATA_PLANE_OVERLOAD_RESERVE_ITEMS, Math.floor(dataPlaneSendQueueHardCap / 4))),
  ));
  dataPlaneWsHighWaterBytes = Math.max(1, Math.trunc(options.wsHighWaterBytes ?? DEFAULT_DATA_PLANE_WS_HIGH_WATER_BYTES));
  dataPlaneWsLowWaterBytes = Math.max(
    0,
    Math.min(dataPlaneWsHighWaterBytes, Math.trunc(options.wsLowWaterBytes ?? DEFAULT_DATA_PLANE_WS_LOW_WATER_BYTES)),
  );
}

export class ServerLink {
  private ws: WebSocket | CoreLaneSocket | null = null;
  /**
   * Pure observability, shared with the controlled-node runtime (see
   * src/node/startup-diagnostics.ts): the full daemon's connect/auth
   * lifecycle written to the same startup-diagnostics.log convention.
   * Unlike a controlled node, the full daemon has no health-lease concept,
   * so only connect/auth events are recorded here.
   */
  private readonly diagnostics = getStartupDiagnosticsLog();
  private handlers: MessageHandler[] = [];
  private openHandlers: Array<() => void> = [];
  private binaryHandlers: BinaryMessageHandler[] = [];
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private statsTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private loopProbeTimer?: ReturnType<typeof setInterval>;
  /** One-shot synchronous block used only by isolated real-daemon tests. */
  private testMainThreadBlockScheduled = false;
  /** Wall-clock of the last event-loop probe tick; 0 when not running. */
  private lastLoopProbeAt = 0;
  private mainStallRestartIssued = false;
  private pongTimer?: ReturnType<typeof setTimeout>;
  /** A6 connect-timeout watchdog. Cleared on open/close/error. */
  private connectTimeoutTimer?: ReturnType<typeof setTimeout>;
  private backoffMs = INITIAL_BACKOFF_MS;
  /** True once the server has sent at least one message on the current socket,
   *  proving auth was accepted. Reset on every new connect() call.
   *  Backoff is only reset to INITIAL when this flips to true — so a
   *  permanent auth_failed loop (server closes immediately, never sends) keeps
   *  the exponential back-off instead of retrying at 500 ms forever. */
  private serverAuthConfirmedOnCurrentSocket = false;
  private stopping = false;
  private reconnecting = false;
  /** True once this link has completed at least one successful open. Gates the
   *  reconnect state-resync so a daemon's FIRST connect (startup already runs
   *  its own full session sync) does not double-broadcast. */
  private hadConnectedBefore = false;
  /** Running total of content-bearing timeline events dropped while link down. */
  private timelineDropsWhileLinkDown = 0;
  private lastTimelineDropLogAt = 0;
  private lastPong = 0;               // timestamp of last received message (any message counts as proof of life)
  /** Send times (Date.now) of heartbeats not yet acked, oldest first. */
  private unackedHeartbeatSentAts: number[] = [];
  private lastHeartbeatRoundTripMs: number | null = null;
  private uplinkCongested = false;
  /** True once THIS connection has received at least one heartbeat_ack. An
   *  older self-hosted server that only ever answers with a ws pong never
   *  sets this, so the ack-based watchdog below never applies to it -- the
   *  existing silence/pong recycling is still what catches a truly dead
   *  connection to that kind of server. */
  private hasReceivedHeartbeatAck = false;
  private seq = 0;
  private readonly workerUrl: string;
  private readonly serverId: string;
  private readonly token: string;
  private readonly authorizedSessions?: string[];
  private readonly authorizedSessionsProvider?: () => string[];
  readonly daemonVersion = DAEMON_VERSION;
  private helloEpoch = 0;
  private lastHelloSentAt = 0;
  private sendBacklogStartedAt: number | null = null;
  private dataPlaneSendQueue: DataPlaneSendQueueItem[] = [];
  private dataPlaneSendQueueBytes = 0;
  private dataPlaneSendScheduled = false;
  private dataPlaneDrainTimer?: ReturnType<typeof setTimeout>;
  private dataPlaneSocketBackpressured = false;
  private dataPlaneOverloadReconnectRequested = false;
  private lastDataPlaneBackpressureLogAt = 0;
  private suppressedDataPlaneBackpressureLogs = 0;
  private dataPlaneQueueStartedAt: number | null = null;
  private p2pWorkflowCapabilities: readonly string[] = [];
  private lastRuntimeLinkStatusWriteAt = 0;
  private connectionGeneration = 0;
  private lastOpenGeneration = 0;
  private coreLaneConnectionSnapshot: { generation: number; token: CoreLaneConnectionToken } | null = null;
  private readonly pendingTurnAuthorityRefreshes = new Map<string, {
    generation: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (res: TurnAuthorityRefreshResponseMessage) => void;
  }>();

  private clearPendingTurnAuthorityRefreshes(reason: string): void {
    for (const [requestId, pending] of this.pendingTurnAuthorityRefreshes.entries()) {
      clearTimeout(pending.timer);
      this.pendingTurnAuthorityRefreshes.delete(requestId);
      pending.resolve({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId,
        ok: false,
        reason,
      });
    }
  }

  getConnectionGeneration(): number {
    return this.connectionGeneration;
  }

  constructor(opts: ServerLinkOpts) {
    this.workerUrl = opts.workerUrl;
    this.serverId = opts.serverId;
    this.token = opts.token;
    this.authorizedSessions = opts.authorizedSessions;
    this.authorizedSessionsProvider = opts.authorizedSessionsProvider;
    this.diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.PROCESS_START, {
      platform: process.platform,
      pid: process.pid,
    });
  }

  getServerId(): string {
    return this.serverId;
  }

  private incognitoServerReady = false;

  supportsIncognitoSessions(): boolean { return this.incognitoServerReady; }

  connect(): void {
    this.incognitoServerReady = false;
    this.connectionGeneration += 1;
    this.coreLaneConnectionSnapshot = null;
    this.dropExpiredDataPlaneSendItems(performance.now(), 'connect_replacement');
    // A new authentication attempt replaces all authority learned over the
    // prior socket, even if that socket never delivers a close event.
    clearServerLinkSecurity('connect_replacement');
    cleanupTcpTunnelsForLink(this);
    void cleanupStagedTempFilesForLink(this).catch(() => {});
    // Clean up previous connection if any
    this.stopHeartbeat();
    this.stopWatchdog();
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = undefined; }

    // Close previous socket before creating a new one. Without this, the
    // regular `error` / `close` → `scheduleReconnect()` → `connect()` path
    // orphans the old WebSocket: the stale-check guards (`this.ws !== ws`)
    // in the open/message/close handlers let the old WS's events drop safely,
    // but no one actually calls `close()` on it. The OS keeps the TCP socket
    // ESTAB for minutes until network timeout, and the Node WebSocket
    // instance keeps its internal buffers, TLS state, and event emitter
    // closures alive the whole time. Under reconnect flapping we observed
    // 7 parallel ESTAB connections on a single daemon which correlated with
    // the OOM cascade. `forceReconnect()` already does this; regular
    // scheduled reconnects must too.
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }

    const wsUrl = this.workerUrl.replace(/^http/, 'ws') + `/api/server/${this.serverId}/ws`;
    logger.info({ url: wsUrl }, 'ServerLink: connecting');
    this.diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.WS_CONNECT_ATTEMPT, {});
    this.recordRuntimeLinkStatus({ state: 'connecting', workerUrl: this.workerUrl, serverId: this.serverId });
    this.reconnecting = false;
    this.serverAuthConfirmedOnCurrentSocket = false;
    // Production uses the worker-owned control socket so a synchronous main
    // thread task cannot pause auth, heartbeat, reconnect, or priority sends.
    // Vitest keeps the injectable in-process socket for deterministic protocol
    // tests; IMCODES_CORE_LINK_WORKER=0 is the documented field kill switch.
    const useCoreLaneWorker = coreLaneWorkerEnabled();
    const auth = JSON.stringify({
      type: 'auth',
      serverId: this.serverId,
      token: this.token,
      daemonVersion: this.daemonVersion,
      [DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.AUTH_REVISION_FIELD]:
        DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.REVISION,
      [SHARED_CONTEXT_RUNTIME_CAPABILITY_PROTOCOL.AUTH_BACKENDS_FIELD]:
        SHARED_CONTEXT_RUNTIME_BACKENDS,
      supportsSessionRestartResponse: true,
      supportsCloudDocSummaryAck: true,
    });
    const ws = useCoreLaneWorker
      ? new CoreLaneSocket(wsUrl, {
        auth,
        daemonVersion: this.daemonVersion,
        stallRestartMs: Number(process.env.IMCODES_CORE_LANE_STALL_RESTART_MS
          ?? CORE_LANE_STALL_RESTART_DEFAULT_MS),
        heartbeatMs: HEARTBEAT_MS,
        connectTimeoutMs: CONNECT_TIMEOUT_MS,
        authorizedSessions: this.authorizedSessions,
        onDiagnostic: ({ code, detail }) => {
          logger.warn({ code, detail }, 'ServerLink: core-lane worker diagnostic');
        },
      })
      : new WebSocket(wsUrl);
    this.ws = ws;
    // Both implementations expose the browser WebSocket event surface; the
    // worker facade intentionally keeps a narrower listener type. Normalize
    // the local view once so protocol handlers remain identical in tests and
    // production without weakening ServerLink's public API.
    const eventSocket = ws as unknown as WebSocket;

    // Audit fix (94b9b837-822 / A6) — kill the connect attempt after
    // CONNECT_TIMEOUT_MS so a hung TCP SYN cannot wedge the daemon
    // for 75-127 s. Cleared on any of open/close/error.
    if (this.connectTimeoutTimer) clearTimeout(this.connectTimeoutTimer);
    this.connectTimeoutTimer = useCoreLaneWorker ? undefined : setTimeout(() => {
      if (this.ws !== ws) return;
      if (ws.readyState === WebSocket.OPEN) return;
      logger.warn(
        { url: wsUrl, timeoutMs: CONNECT_TIMEOUT_MS },
        'ServerLink: connect timeout — closing socket so reconnect can proceed',
      );
      try { ws.close(); } catch { /* ignore */ }
      // close handler will schedule reconnect.
    }, CONNECT_TIMEOUT_MS);
    try { (this.connectTimeoutTimer as { unref?: () => void } | undefined)?.unref?.(); } catch { /* ignore */ }

    const clearConnectTimeout = () => {
      if (this.connectTimeoutTimer) {
        clearTimeout(this.connectTimeoutTimer);
        this.connectTimeoutTimer = undefined;
      }
    };

    eventSocket.addEventListener('open', () => {
      if (this.ws !== ws) return; // replaced before open
      if (this.connectionGeneration <= this.lastOpenGeneration) {
        this.connectionGeneration = this.lastOpenGeneration + 1;
        this.dropExpiredDataPlaneSendItems(performance.now(), 'open_generation_advance');
      }
      this.lastOpenGeneration = this.connectionGeneration;
      if (ws instanceof CoreLaneSocket) {
        const token = ws.getConnectionToken();
        this.coreLaneConnectionSnapshot = token
          ? { generation: this.connectionGeneration, token }
          : null;
      } else {
        this.coreLaneConnectionSnapshot = null;
      }
      clearConnectTimeout();
      logger.info('ServerLink: connected');
      this.diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.WS_CONNECT_ESTABLISHED, {});
      // The auth frame is sent a few lines below, synchronously in this same
      // handler, before anything can yield back to the event loop — safe to
      // record it as sent right here, without ever logging the frame itself
      // (it carries `token`).
      this.diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.AUTH_SENT, {});
      this.dataPlaneSocketBackpressured = false;
      this.dataPlaneOverloadReconnectRequested = false;
      this.resetLinkCongestion();
      this.lastPong = Date.now();
      this.recordRuntimeLinkStatus({
        state: 'connected',
        workerUrl: this.workerUrl,
        serverId: this.serverId,
        lastConnectedAt: this.lastPong,
        clearError: true,
      });
      // Send auth handshake immediately — server closes the socket if this is not
      // the first message or if credentials are invalid (5s timeout enforced server-side).
      // The worker sends auth before publishing `open`, so a synchronous main
      // thread stall cannot delay the first protocol frame. The in-process
      // test socket keeps the historical path for deterministic tests.
      if (!useCoreLaneWorker) ws.send(auth);
      this.sendDaemonHello();
      for (const handler of this.openHandlers) {
        try { handler(); } catch (err) { logger.warn({ err }, 'ServerLink: open handler failed'); }
      }
      // Wire transport relay so provider callbacks can send events to browsers via this socket.
      setTransportRelaySend((msg) => {
        try {
          this.send(msg);
        } catch {
          // Not connected — transport relay events are best-effort
        }
      });
      setProviderRegistryServerLink(this);
      // Same link for code that is not handed one, plus a replay of any sub-session close the server missed while we were offline.
      setActiveServerLink(this);
      flushPendingSubSessionClosedNotices(this);
      flushPendingSubSessionPinSyncs(this);
      flushPendingAdvisoryCouncilSyncs(this);
      void refreshDaemonCliControlState().catch(() => {});
      this.startHeartbeat(useCoreLaneWorker);
      this.startWatchdog(useCoreLaneWorker);
      this.scheduleTestMainThreadBlock();

      // Flush any acks that couldn't be sent before/during previous disconnects.
      // The outbox handles ordering, attempt caps, TTL, and isConnected() gating.
      const outbox = getDefaultAckOutbox();
      const sender = Object.assign(
        (msg: Parameters<typeof this.send>[0]) => this.trySend(msg),
        { isConnected: () => this.isConnected() },
      );
      outbox.flushOnReconnect(sender).catch((err) => {
        logger.warn({ err }, 'AckOutbox flush on reconnect failed');
      });
      const sendUpgradeBlockedFrame = (message: unknown): boolean => {
        if (this.ws !== ws) return false;
        return this.trySend(message);
      };
      getDefaultUpgradeBlockedOutbox()
        .flushOnReconnect(sendUpgradeBlockedFrame, this.daemonVersion)
        .then(() => {
          // Connection-bound barrier: the server must not arm an automatic
          // upgrade until this daemon has finished reading and replaying its
          // persisted terminal blocker. Binding the sender to `ws` prevents a
          // delayed flush from an old connection from certifying a replacement.
          sendUpgradeBlockedFrame({
            type: DAEMON_MSG.UPGRADE_BLOCKED_SYNC,
            revision: DAEMON_UPGRADE_BLOCKED_SYNC_PROTOCOL.REVISION,
          });
        })
        .catch((err) => {
          // Fail closed. Without a successful outbox read we cannot prove that
          // the previous install did not terminally fail, so no sync-complete
          // frame is sent and the server keeps automatic upgrade gated.
          logger.warn({ err }, 'UpgradeBlockedOutbox flush on reconnect failed');
        });

      // Resume the data-plane drain after reconnect. Anything that piled up
      // in `dataPlaneSendQueue` while the link was down is now safe to send
      // because the new socket is OPEN. Without this kick the queue would
      // sit there until the next enqueue happened to schedule another flush.
      this.flushDataPlaneAfterReconnect();

      // Control-plane messages (live timeline events, incl. the authoritative
      // `session.state: idle`) are DROPPED by trySend while the socket is not
      // OPEN — there is no queue or replay for them. A turn that settles inside
      // an outage window therefore leaves the server and every browser showing
      // "working" forever. On every RE-connect, let the session layer
      // re-broadcast each transport session's current authoritative state so
      // the lost snapshot heals within one round-trip.
      if (this.hadConnectedBefore && serverLinkReconnectResyncHandler) {
        const handler = serverLinkReconnectResyncHandler;
        setImmediate(() => {
          try {
            handler();
          } catch (err) {
            logger.warn({ err }, 'ServerLink: reconnect state resync handler failed');
          }
        });
      }
      this.hadConnectedBefore = true;

      // Refresh the supervisor global-defaults cache on every (re)connect so
      // user edits to "Global custom instructions" land in the daemon within
      // one WS round-trip, not next restart. See `supervisor-defaults-cache.ts`.
      void (async () => {
        // Yield once so short-lived callers (or tests) that disconnect right after
        // 'open' do not trigger late dynamic module imports or HTTP refreshes.
        await Promise.resolve();
        if (this.ws !== ws) return;
        try {
          const { refreshSupervisorDefaultsCache } = await import('./supervisor-defaults-cache.js');
          if (this.ws !== ws) return;
          await refreshSupervisorDefaultsCache();
        } catch (err) {
          logger.debug({ err }, 'supervisor-defaults-cache: reconnect refresh failed');
        }
        if (this.ws !== ws) return;
        try {
          const { refreshRepoCallbackMonitor } = await import('./repo-callback-monitor.js');
          if (this.ws !== ws) return;
          await refreshRepoCallbackMonitor();
        } catch (err) {
          logger.debug({ err }, 'repo-callback-monitor: reconnect refresh failed');
        }
      })();
    });

    eventSocket.addEventListener('error', (event) => {
      if (this.ws !== ws) return; // stale socket — a newer connection already took over
      this.connectionGeneration += 1;
      this.coreLaneConnectionSnapshot = null;
      this.dropExpiredDataPlaneSendItems(performance.now(), 'socket_error_generation_advance');
      clearConnectTimeout();
      const errorMessage = (event as ErrorEvent).message ?? 'unknown';
      clearServerLinkSecurity('socket_error');
      this.clearPendingTurnAuthorityRefreshes('ws_disconnected');
      defaultDaemonLiveControlP2pManager.closePending('ws_disconnected');
      cleanupTcpTunnelsForLink(this);
      void cleanupStagedTempFilesForLink(this).catch(() => {});
      logger.warn({ error: errorMessage }, 'ServerLink: error');
      this.diagnostics.record(STARTUP_DIAGNOSTIC_EVENT.WS_CONNECT_FAILED, { reason: errorMessage });
      this.recordRuntimeLinkStatus({
        state: 'disconnected',
        lastDisconnectedAt: Date.now(),
        lastError: errorMessage,
      });
      // Close event *should* fire after error, but in edge cases (non-101 response,
      // DNS failure) it may not. Schedule reconnect as a safety net — scheduleReconnect()
      // is idempotent (guards with `this.reconnecting`), so no double-reconnect risk
      // when close does fire.
      // A worker-owned socket reconnects itself. Scheduling a second worker
      // here would race its bounded backoff and create duplicate connections.
      if (!this.stopping && !useCoreLaneWorker) this.scheduleReconnect();
    });

    eventSocket.addEventListener('message', (event: MessageEvent) => {
      if (this.ws !== ws) return; // stale socket
      this.lastPong = Date.now();
      // First message from the server proves auth was accepted. Reset backoff
      // here (not on socket open) so a permanent auth_failed loop — where the
      // server closes immediately and never sends — keeps exponential back-off.
      if (!this.serverAuthConfirmedOnCurrentSocket) {
        this.serverAuthConfirmedOnCurrentSocket = true;
        this.backoffMs = INITIAL_BACKOFF_MS;
      }
      if (typeof event.data !== 'string') {
        void (async () => {
          const buffer = await toWebSocketBinaryBuffer(event.data);
          if (this.ws !== ws) return; // stale socket after async Blob read
          for (const h of this.binaryHandlers) h(buffer);
        })().catch((err) => {
          logger.warn({ err }, 'ServerLink: binary message decode failed');
        });
        return;
      }
      try {
        const msg = JSON.parse(event.data);
        if (
          msg?.type === DAEMON_MSG.UPGRADE_BLOCKED_ACK
          && typeof msg.failureId === 'string'
          && (
            msg.disposition === DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.ACCEPTED
            || msg.disposition === DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.OBSOLETE
            || msg.disposition === DAEMON_UPGRADE_BLOCKED_ACK_DISPOSITION.SUPERSEDED
          )
        ) {
          void getDefaultUpgradeBlockedOutbox()
            .acknowledge(msg.failureId, msg.disposition)
            .catch((err) => {
              logger.warn({ err, failureId: msg.failureId }, 'UpgradeBlockedOutbox ack handling failed');
            });
          return;
        }
        if (msg?.type === SESSION_INCOGNITO_SERVER_READY) {
          if (!this.incognitoServerReady) {
            this.incognitoServerReady = true;
            this.sendDaemonHello();
          }
          return;
        }
        if (msg?.type === 'heartbeat_ack') {
          this.observeHeartbeatAck(msg[CLOCK_SYNC_FIELD.SENT_AT], this.lastPong);
          // Heartbeat acks are the CLI/status proof-of-life source. They must
          // not be throttled behind a just-written heartbeat-sent record, or
          // the runtime file can report a false stale link while acks are
          // arriving normally.
          this.recordRuntimeLinkStatus({
            state: 'connected',
            lastHeartbeatAckAt: this.lastPong,
            clearError: true,
          });
          if (isDaemonCliControlNeedsRecovery()) {
            void refreshDaemonCliControlState().catch(() => {});
          }
        }
        if (isTurnAuthorityRefreshResponseMessage(msg)) {
          const pending = this.pendingTurnAuthorityRefreshes.get(msg.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingTurnAuthorityRefreshes.delete(msg.requestId);
            pending.resolve(msg);
          }
          const inboundId = (event as MessageEvent & { inboundId?: unknown }).inboundId;
          if (useCoreLaneWorker && typeof inboundId === 'string') {
            (ws as unknown as CoreLaneSocket).commitInbound(inboundId);
          }
          return;
        }
        for (const h of this.handlers) h(msg);
        const inboundId = (event as MessageEvent & { inboundId?: unknown }).inboundId;
        if (useCoreLaneWorker && typeof inboundId === 'string') {
          (ws as unknown as CoreLaneSocket).commitInbound(inboundId);
        }
      } catch {
        // ignore parse errors
      }
    });

    eventSocket.addEventListener('close', (event: CloseEvent) => {
      // If this.ws has already been replaced by a newer socket (e.g. because we called
      // connect() again while this socket was still in-flight), the server will close
      // this one with 1001 "replaced" — that's expected and we must NOT reconnect,
      // otherwise the newer connection gets kicked and we loop forever.
      if (this.ws !== ws) return;
      this.incognitoServerReady = false;
      this.connectionGeneration += 1;
      this.coreLaneConnectionSnapshot = null;
      this.dropExpiredDataPlaneSendItems(performance.now(), 'socket_close_generation_advance');
      clearConnectTimeout();
      logger.info({ code: event.code, reason: event.reason }, 'ServerLink: closed');
      clearServerLinkSecurity('socket_close');
      this.clearPendingTurnAuthorityRefreshes('ws_disconnected');
      defaultDaemonLiveControlP2pManager.closePending('ws_disconnected');
      cleanupTcpTunnelsForLink(this);
      void cleanupStagedTempFilesForLink(this).catch(() => {});
      this.recordRuntimeLinkStatus({
        state: 'disconnected',
        lastDisconnectedAt: Date.now(),
        lastError: event.reason || `closed:${event.code}`,
      });
      this.stopHeartbeat();
      this.stopWatchdog();
      setTransportRelaySend(() => { /* disconnected — discard */ });
      if (!this.stopping && !useCoreLaneWorker) this.scheduleReconnect();
    });
  }

  getWsBufferedAmount(): number {
    return typeof this.ws?.bufferedAmount === 'number' ? this.ws.bufferedAmount : 0;
  }

  send(msg: unknown): void {
    if (this.shouldDeferDataPlaneSend(msg)) {
      if (this.enqueueDataPlaneSend(msg)) this.scheduleDataPlaneFlush();
      return;
    }
    this.trySend(msg);
  }

  /**
   * Send only while the connection stays on `expectedGeneration` and its socket
   * is currently OPEN. Never buffers into CoreLaneSocket reconnect queues or
   * across connection generations.
   */
  sendIfSameConnection(expectedGeneration: number, msg: unknown): boolean {
    if (this.connectionGeneration !== expectedGeneration) return false;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    let coreLaneToken: CoreLaneConnectionToken | undefined;
    if (this.ws instanceof CoreLaneSocket) {
      if (!this.coreLaneConnectionSnapshot || this.coreLaneConnectionSnapshot.generation !== expectedGeneration) {
        return false;
      }
      coreLaneToken = this.coreLaneConnectionSnapshot.token;
    }
    if (this.shouldDeferDataPlaneSend(msg)) {
      if (this.enqueueDataPlaneSend(msg, expectedGeneration, coreLaneToken)) this.scheduleDataPlaneFlush();
      return true;
    }
    return this.trySend(msg, coreLaneToken);
  }

  trySend(msg: unknown, expectedCoreLaneToken?: CoreLaneConnectionToken): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (expectedCoreLaneToken !== undefined) {
        return false;
      }
      // The worker-owned socket retains a bounded control queue while it is
      // reconnecting. This is the core-lane exception to the historical
      // best-effort drop rule: chat/control receipts must not disappear just
      // because the main thread observed the transient CLOSED state.
      if (this.ws instanceof CoreLaneSocket) {
        try {
          this.seq++;
          const serialized = stringifyForServerSend(msg, this.seq);
          this.ws.send(serialized.payload, 'priority');
          return true;
        } catch (err) {
          logger.warn({ err }, 'ServerLink: core-lane queue rejected control send');
        }
      }
      if (messageTypeOf(msg) === DAEMON_MSG.TURN_AUTHORITY_REVOKE && this.ws) {
        this.forceReconnect('turn_authority_revoke_send_failed');
      } else {
        clearServerLinkSecurity('send_without_open_socket');
      }
      // Best-effort: silently drop messages when the link isn't up. Throwing
      // here would become an unhandled rejection in any fire-and-forget
      // caller (handleP2pConfigSave, repo-handler, command-handler, etc.)
      // since the daemon must never die from transient disconnects.
      // Callers that need delivery confirmation should check isConnected()
      // or await a response event before acting on `send()`.
      //
      // "Silently" used to be literal. Live timeline events are control-plane, so
      // this branch is where a chat message vanishes with no queue and no replay
      // — the browser then only recovers it via a no-lower-bound backfill. Now
      // that activation/reconnect heals that automatically, an increase in the
      // underlying drop rate would be invisible, so count it. Only
      // content-bearing events are counted; `agent.status` fires ~1/s during a
      // turn and would bury the signal.
      this.recordTimelineDropWhileLinkDown(msg);
      return false;
    }
    try {
      this.seq++;
      const serialized = stringifyForServerSend(msg, this.seq);
      const bufferedAmountBefore = typeof this.ws.bufferedAmount === 'number' ? this.ws.bufferedAmount : undefined;
      const sendStart = performance.now();
      const sendBacklogAgeMs = this.updateSendBacklogAge(bufferedAmountBefore, sendStart);
      const outboundQueueDepth = this.dataPlaneSendQueue.length;
      const outboundQueueBytes = this.dataPlaneSendQueueBytes;
      const outboundQueueAgeMs = this.dataPlaneQueueStartedAt === null ? 0 : sendStart - this.dataPlaneQueueStartedAt;
      if (this.ws instanceof CoreLaneSocket) {
        const priority = this.shouldDeferDataPlaneSend(msg) ? 'normal' : 'priority';
        if (expectedCoreLaneToken !== undefined) {
          if (!this.ws.sendIfSameConnection(expectedCoreLaneToken, serialized.payload, priority)) {
            return false;
          }
        } else {
          this.ws.send(serialized.payload, priority);
        }
      } else {
        this.ws.send(serialized.payload);
      }
      const bufferedAmountAfter = typeof this.ws.bufferedAmount === 'number' ? this.ws.bufferedAmount : undefined;
      if ((bufferedAmountAfter ?? 0) > 0 && this.sendBacklogStartedAt === null) {
        this.sendBacklogStartedAt = sendStart;
      } else if ((bufferedAmountAfter ?? 0) === 0) {
        this.sendBacklogStartedAt = null;
      }
      recordServerSend({
        msgType: serialized.msgType,
        commandId: serialized.commandId,
        jsonBytes: serialized.jsonBytes,
        stringifyMs: serialized.stringifyMs,
        wsSendMs: performance.now() - sendStart,
        bufferedAmountBefore,
        bufferedAmountAfter,
        sendBacklogAgeMs,
        outboundQueueDepth,
        outboundQueueBytes,
        outboundQueueAgeMs,
        recipientCount: 1,
        success: true,
      });
      return true;
    } catch (err) {
      // A data-plane payload rejected by the worker socket's normal queue must
      // not remain at the head of the deferred queue forever.  Convert it to a
      // compact, priority-lane request error so the browser can leave loading
      // and retry/close while command acks and heartbeats retain their lane.
      // Only handle the explicit queue-cap error; reconnect/socket failures
      // still keep the original payload for the existing retry path.
      if (
        isCoreLaneQueueFullError(err)
        && this.ws instanceof CoreLaneSocket
        && this.shouldDeferDataPlaneSend(msg)
      ) {
        const fallback = compactDataPlaneBackpressureResponse(msg);
        if (fallback) {
          try {
            this.seq++;
            const serialized = stringifyForServerSend(fallback, this.seq);
            this.ws.send(serialized.payload, 'priority');
            recordServerSend({
              msgType: serialized.msgType,
              commandId: serialized.commandId,
              jsonBytes: serialized.jsonBytes,
              stringifyMs: serialized.stringifyMs,
              wsSendMs: 0,
              bufferedAmountBefore: undefined,
              bufferedAmountAfter: undefined,
              sendBacklogAgeMs: undefined,
              outboundQueueDepth: this.dataPlaneSendQueue.length,
              outboundQueueBytes: this.dataPlaneSendQueueBytes,
              outboundQueueAgeMs: this.dataPlaneQueueStartedAt === null
                ? 0
                : performance.now() - this.dataPlaneQueueStartedAt,
              recipientCount: 1,
              success: true,
            });
            incrementCounter('serverlink_data_plane_queue_full_response', {
              msgType: serialized.msgType ?? 'unknown',
            });
            return true;
          } catch {
            // Preserve the original failure path if the reserved priority lane
            // is also unavailable.
          }
        }
      }
      if (messageTypeOf(msg) === DAEMON_MSG.TURN_AUTHORITY_REVOKE) {
        // Revoke failed while socket looked OPEN (e.g. CoreLaneSocket queue full): force-close
        // so server WS disconnect sweep immediately deletes all grants for this serverId.
        this.forceReconnect('turn_authority_revoke_send_failed');
      } else {
        clearServerLinkSecurity('socket_send_error');
      }
      recordServerSend({
        msgType: typeof (msg as { type?: unknown })?.type === 'string' ? (msg as { type: string }).type : undefined,
        commandId: typeof (msg as { commandId?: unknown })?.commandId === 'string' ? (msg as { commandId: string }).commandId : undefined,
        jsonBytes: 0,
        stringifyMs: 0,
        wsSendMs: 0,
        bufferedAmountBefore: undefined,
        bufferedAmountAfter: undefined,
        sendBacklogAgeMs: undefined,
        outboundQueueDepth: this.dataPlaneSendQueue.length,
        outboundQueueBytes: this.dataPlaneSendQueueBytes,
        outboundQueueAgeMs: this.dataPlaneQueueStartedAt === null ? 0 : performance.now() - this.dataPlaneQueueStartedAt,
        recipientCount: 1,
        success: false,
      });
      logger.warn({ err }, 'ServerLink: send failed');
      return false;
    }
  }

  private updateSendBacklogAge(bufferedAmountBefore: number | undefined, now: number): number | undefined {
    if (bufferedAmountBefore === undefined) return undefined;
    if (bufferedAmountBefore <= 0) return 0;
    this.sendBacklogStartedAt ??= now;
    return now - this.sendBacklogStartedAt;
  }

  private shouldDeferDataPlaneSend(msg: unknown): boolean {
    const msgType = messageTypeOf(msg);
    return classifyServerSendPlane(msgType) === 'data';
  }

  private enqueueDataPlaneSend(
    msg: unknown,
    connectionGeneration?: number,
    coreLaneToken?: CoreLaneConnectionToken,
  ): boolean {
    const now = performance.now();
    const msgType = messageTypeOf(msg);
    const requestId = requestIdOf(msg);
    const estimatedBytes = dataPlaneMessageBytes(msg);
    this.dropExpiredDataPlaneSendItems(now, 'enqueue_stale');
    const normalCountCap = Math.max(1, dataPlaneSendQueueHardCap - dataPlaneOverloadReserveItems);
    const normalByteCap = Math.max(1, dataPlaneSendQueueMaxBytes - dataPlaneOverloadReserveBytes);
    const countLimited = this.dataPlaneSendQueue.length >= normalCountCap;
    const byteLimited = !Number.isFinite(estimatedBytes)
      || estimatedBytes > normalByteCap
      || this.dataPlaneSendQueueBytes + estimatedBytes > normalByteCap;
    if (countLimited || byteLimited) {
      const reason = countLimited ? 'hard_count_cap_reject_new' : 'hard_byte_cap_reject_new';
      const overflowResponse = compactDataPlaneBackpressureResponse(msg);
      recordServerLinkDataPlaneBackpressure({
        msgType,
        requestId,
        reason,
        queueDepth: this.dataPlaneSendQueue.length,
        queueBytes: this.dataPlaneSendQueueBytes,
        messageBytes: Number.isFinite(estimatedBytes) ? estimatedBytes : -1,
        maxQueueBytes: dataPlaneSendQueueMaxBytes,
        wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
        softCap: dataPlaneSendQueueSoftCap,
        hardCap: dataPlaneSendQueueHardCap,
        overflow: 1,
      });
      incrementCounter('serverlink_data_plane_overload', { msgType: msgType ?? 'unknown', reason });
      this.logDataPlaneBackpressure({
        msgType,
        requestId,
        reason,
        queueDepth: this.dataPlaneSendQueue.length,
        queueBytes: this.dataPlaneSendQueueBytes,
        messageBytes: Number.isFinite(estimatedBytes) ? estimatedBytes : undefined,
        maxQueueBytes: dataPlaneSendQueueMaxBytes,
        wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
      }, 'ServerLink: rejected data-plane payload at bounded queue');
      // Compact failures are data-plane responses too: sending them directly
      // while bufferedAmount is stuck merely moves an unbounded strong
      // reference stream into the WebSocket implementation. Queue them inside
      // the reserved portion of the same hard byte/count budget instead.
      if (overflowResponse && this.enqueueCompactDataPlaneOverloadResponse(overflowResponse, now)) {
        return true;
      }
      // If even the bounded reply reserve is exhausted, recycle the wedged
      // socket once. The close is an explicit retry signal and releases its
      // native send buffer; accepted queue entries remain ordered for the next
      // connection. Never keep appending to an OPEN-but-undrainable socket.
      this.requestDataPlaneOverloadReconnect(reason);
      return false;
    }
    if (this.dataPlaneSendQueue.length >= dataPlaneSendQueueSoftCap) {
      const overflow = Math.max(0, this.dataPlaneSendQueue.length - dataPlaneSendQueueSoftCap + 1);
      recordServerLinkDataPlaneBackpressure({
        msgType,
        requestId,
        queueDepth: this.dataPlaneSendQueue.length,
        softCap: dataPlaneSendQueueSoftCap,
        hardCap: dataPlaneSendQueueHardCap,
        queueBytes: this.dataPlaneSendQueueBytes,
        messageBytes: estimatedBytes,
        maxQueueBytes: dataPlaneSendQueueMaxBytes,
        wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
        overflow,
      });
      this.logDataPlaneBackpressure({
        msgType,
        requestId,
        overflow,
        queueDepth: this.dataPlaneSendQueue.length,
        softCap: dataPlaneSendQueueSoftCap,
        hardCap: dataPlaneSendQueueHardCap,
        queueBytes: this.dataPlaneSendQueueBytes,
        messageBytes: estimatedBytes,
        maxQueueBytes: dataPlaneSendQueueMaxBytes,
        wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
      }, 'ServerLink: data-plane queue backpressure');
    }
    this.dataPlaneSendQueue.push({
      msg,
      msgType,
      requestId,
      ...(connectionGeneration !== undefined ? { connectionGeneration } : {}),
      ...(coreLaneToken !== undefined ? { coreLaneToken } : {}),
      enqueuedAt: now,
      deadlineAt: now + dataPlaneSendStaleMs,
      estimatedBytes,
    });
    this.dataPlaneSendQueueBytes += estimatedBytes;
    this.dataPlaneQueueStartedAt ??= now;
    return true;
  }

  private enqueueCompactDataPlaneOverloadResponse(msg: Record<string, unknown>, now: number): boolean {
    const estimatedBytes = dataPlaneMessageBytes(msg);
    if (!Number.isFinite(estimatedBytes)
      || this.dataPlaneSendQueue.length >= dataPlaneSendQueueHardCap
      || this.dataPlaneSendQueueBytes + estimatedBytes > dataPlaneSendQueueMaxBytes) return false;
    this.dataPlaneSendQueue.push({
      msg,
      msgType: messageTypeOf(msg),
      requestId: requestIdOf(msg),
      enqueuedAt: now,
      deadlineAt: now + dataPlaneSendStaleMs,
      estimatedBytes,
    });
    this.dataPlaneSendQueueBytes += estimatedBytes;
    this.dataPlaneQueueStartedAt ??= now;
    incrementCounter('serverlink_data_plane_overload_response_queued', {
      msgType: messageTypeOf(msg) ?? 'unknown',
    });
    return true;
  }

  private requestDataPlaneOverloadReconnect(reason: string): void {
    if (this.dataPlaneOverloadReconnectRequested) return;
    this.dataPlaneOverloadReconnectRequested = true;
    incrementCounter('serverlink_data_plane_overload_reconnect', { reason });
    this.logDataPlaneBackpressure({
      reason: 'overload_reply_reserve_exhausted',
      queueDepth: this.dataPlaneSendQueue.length,
      queueBytes: this.dataPlaneSendQueueBytes,
      maxQueueBytes: dataPlaneSendQueueMaxBytes,
      wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
    }, 'ServerLink: recycling socket after bounded overload reserve exhausted');
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.close(1013, 'data_plane_backpressure');
    }
  }

  private logDataPlaneBackpressure(fields: Record<string, unknown>, message: string): void {
    const now = Date.now();
    if (now - this.lastDataPlaneBackpressureLogAt < DATA_PLANE_BACKPRESSURE_LOG_INTERVAL_MS) {
      this.suppressedDataPlaneBackpressureLogs += 1;
      return;
    }
    logger.warn({
      ...fields,
      suppressedSinceLastLog: this.suppressedDataPlaneBackpressureLogs,
    }, message);
    this.lastDataPlaneBackpressureLogAt = now;
    this.suppressedDataPlaneBackpressureLogs = 0;
  }

  private dropExpiredDataPlaneSendItems(now: number, reason: string): void {
    if (this.dataPlaneSendQueue.length === 0) return;
    const live: DataPlaneSendQueueItem[] = [];
    for (const item of this.dataPlaneSendQueue) {
      if (
        item.deadlineAt <= now
        || (item.connectionGeneration !== undefined && item.connectionGeneration !== this.connectionGeneration)
      ) {
        this.dataPlaneSendQueueBytes = Math.max(0, this.dataPlaneSendQueueBytes - item.estimatedBytes);
        this.recordDataPlaneSendItemDropped(item, now, reason);
      }
      else live.push(item);
    }
    if (live.length === this.dataPlaneSendQueue.length) return;
    this.dataPlaneSendQueue = live;
    this.dataPlaneQueueStartedAt = this.dataPlaneSendQueue[0]?.enqueuedAt ?? null;
  }

  private recordDataPlaneSendItemDropped(item: DataPlaneSendQueueItem | undefined, now: number, reason: string): void {
    if (!item) return;
    const ageMs = Math.max(0, now - item.enqueuedAt);
    recordServerLinkDataPlaneStaleDropped({
      msgType: item.msgType,
      requestId: item.requestId,
      reason,
      ageMs,
      staleMs: dataPlaneSendStaleMs,
      queueDepth: this.dataPlaneSendQueue.length,
    });
    logger.warn({
      msgType: item.msgType,
      requestId: item.requestId,
      reason,
      ageMs,
      staleMs: dataPlaneSendStaleMs,
      queueDepth: this.dataPlaneSendQueue.length,
    }, 'ServerLink: dropped stale data-plane send');
  }

  /** True if the underlying socket is in a state where `trySend` is expected
   *  to succeed. Used by the drain loop so we never `shift()` a message off
   *  the queue when the link is disconnected — that would silently drop the
   *  message because `trySend` returns false without enqueuing for retry.
   *  See regression triage for commit 42dfabec ("必须手动刷新页面才更新"). */
  private isLinkSendable(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  private isDataPlaneSocketBelowWatermark(): boolean {
    if (!this.isLinkSendable()) return false;
    const bufferedAmount = typeof this.ws?.bufferedAmount === 'number' ? this.ws.bufferedAmount : 0;
    const congested = this.isUplinkCongested();
    const highWater = congested
      ? Math.min(dataPlaneWsHighWaterBytes, CONGESTED_DATA_PLANE_WS_HIGH_WATER_BYTES)
      : dataPlaneWsHighWaterBytes;
    const lowWater = congested
      ? Math.min(dataPlaneWsLowWaterBytes, CONGESTED_DATA_PLANE_WS_LOW_WATER_BYTES)
      : dataPlaneWsLowWaterBytes;
    if (this.dataPlaneSocketBackpressured) {
      if (bufferedAmount > lowWater) return false;
      this.dataPlaneSocketBackpressured = false;
      incrementCounter('serverlink_data_plane_socket_backpressure_recovered');
      return true;
    }
    if (bufferedAmount >= highWater) {
      this.dataPlaneSocketBackpressured = true;
      incrementCounter('serverlink_data_plane_socket_backpressure', {
        reason: congested ? 'congested_high_water' : 'high_water',
      });
      return false;
    }
    return true;
  }

  private scheduleDataPlaneWatermarkRecheck(): void {
    if (this.dataPlaneDrainTimer || this.stopping || this.dataPlaneSendQueue.length === 0) return;
    this.dataPlaneDrainTimer = setTimeout(() => {
      this.dataPlaneDrainTimer = undefined;
      this.scheduleDataPlaneFlush();
    }, DATA_PLANE_DRAIN_RECHECK_MS);
    this.dataPlaneDrainTimer.unref?.();
  }

  private resetLinkCongestion(): void {
    this.unackedHeartbeatSentAts = [];
    this.lastHeartbeatRoundTripMs = null;
    this.uplinkCongested = false;
    // A new connection has to prove it gets acks again -- reconnecting to a
    // (possibly different) server never carries the proof forward.
    this.hasReceivedHeartbeatAck = false;
  }

  private trackHeartbeatSent(sentAt: number): void {
    this.unackedHeartbeatSentAts.push(sentAt);
    if (this.unackedHeartbeatSentAts.length > MAX_TRACKED_UNACKED_HEARTBEATS) {
      // Keep the OLDEST outstanding send: it is the one that proves how long
      // the link has been failing to return an ack.
      this.unackedHeartbeatSentAts.splice(1, 1);
    }
  }

  private observeHeartbeatAck(echoedSentAt: unknown, receivedAt: number): void {
    // Reaching here at all is the proof: this server sends heartbeat_ack,
    // with or without the clock-echo field below. Once true, the ack-based
    // watchdog is armed for the rest of this connection.
    this.hasReceivedHeartbeatAck = true;
    // Older self-hosted servers send the heartbeat_ack envelope without the
    // clock-echo field. The frame is still an application-level proof; retire
    // the oldest outstanding heartbeat FIFO so the bounded ack watchdog does
    // not reconnect a healthy legacy server every minute.
    if (typeof echoedSentAt !== 'number' || !Number.isFinite(echoedSentAt)) {
      this.unackedHeartbeatSentAts.shift();
      return;
    }
    this.lastHeartbeatRoundTripMs = Math.max(0, receivedAt - echoedSentAt);
    this.unackedHeartbeatSentAts = this.unackedHeartbeatSentAts.filter((sentAt) => sentAt > echoedSentAt);
  }

  /** Current end-to-end link delay: the last measured heartbeat round trip,
   *  or longer if an outstanding heartbeat has already waited longer. */
  linkDelayMs(now: number = Date.now()): number {
    const oldestUnacked = this.unackedHeartbeatSentAts[0];
    const waiting = oldestUnacked === undefined ? 0 : Math.max(0, now - oldestUnacked);
    return Math.max(this.lastHeartbeatRoundTripMs ?? 0, waiting);
  }

  /** True while the uplink is too slow for bulk data to share the socket
   *  freely with control frames. Hysteresis avoids flapping around one value. */
  isUplinkCongested(now: number = Date.now()): boolean {
    const delay = this.linkDelayMs(now);
    if (this.uplinkCongested) {
      if (delay <= LINK_CONGESTION_EXIT_DELAY_MS) {
        this.uplinkCongested = false;
        incrementCounter('serverlink_uplink_congestion_cleared');
      }
    } else if (delay >= LINK_CONGESTION_ENTER_DELAY_MS) {
      this.uplinkCongested = true;
      incrementCounter('serverlink_uplink_congestion_entered');
      logger.warn({ delayMs: delay }, 'ServerLink: uplink congested; limiting bulk data in the socket');
    }
    return this.uplinkCongested;
  }

  /**
   * Drop queued, not-yet-written data-plane replies for a request the server
   * has already abandoned (it timed out or its requester went away). Writing
   * them would spend a congested uplink on bytes the server discards on
   * arrival. Anything already handed to the socket is past recall.
   */
  cancelQueuedDataPlaneRequest(requestId: string): number {
    if (!requestId || this.dataPlaneSendQueue.length === 0) return 0;
    const now = performance.now();
    const live: DataPlaneSendQueueItem[] = [];
    let cancelled = 0;
    for (const item of this.dataPlaneSendQueue) {
      // A fan-out reply (`requestIds`) also serves other requesters; one
      // requester giving up must not take it away from the rest.
      const fanout = (item.msg as { requestIds?: unknown } | null)?.requestIds;
      const servesOthers = Array.isArray(fanout) && fanout.length > 0;
      if (item.requestId === requestId && !servesOthers) {
        this.dataPlaneSendQueueBytes = Math.max(0, this.dataPlaneSendQueueBytes - item.estimatedBytes);
        this.recordDataPlaneSendItemDropped(item, now, 'server_cancelled');
        cancelled += 1;
      } else {
        live.push(item);
      }
    }
    if (cancelled === 0) return 0;
    this.dataPlaneSendQueue = live;
    this.dataPlaneQueueStartedAt = this.dataPlaneSendQueue[0]?.enqueuedAt ?? null;
    incrementCounter('serverlink_data_plane_server_cancelled');
    return cancelled;
  }

  dataPlaneQueueStatsForTests(): { depth: number; bytes: number; socketBackpressured: boolean } {
    return {
      depth: this.dataPlaneSendQueue.length,
      bytes: this.dataPlaneSendQueueBytes,
      socketBackpressured: this.dataPlaneSocketBackpressured,
    };
  }

  /** Public hook for the WS `open` handler to kick the data-plane drain
   *  after reconnect. Without this, anything that piled up in the queue
   *  during the disconnect window would never be flushed. */
  flushDataPlaneAfterReconnect(): void {
    if (this.dataPlaneSendQueue.length === 0) return;
    this.scheduleDataPlaneFlush();
  }

  private scheduleDataPlaneFlush(): void {
    if (this.dataPlaneSendScheduled) return;
    this.dataPlaneSendScheduled = true;
    setImmediate(() => {
      this.dataPlaneSendScheduled = false;
      const now = performance.now();
      this.dropExpiredDataPlaneSendItems(now, 'drain_stale');
      // Peek-then-shift: never remove an item from the queue while the link
      // is down. With the old code (`shift()` followed by `trySend()` whose
      // false return was ignored) every message that happened to be at the
      // head of the queue when the WS went non-OPEN was silently lost. The
      // user-visible result was "messages stopped updating" until a manual
      // page refresh re-issued the request. Now: if the link isn't OPEN we
      // leave the queue intact and let `flushDataPlaneAfterReconnect()` (or
      // a subsequent enqueue) restart the drain.
      const item = this.dataPlaneSendQueue[0];
      if (item === undefined) {
        this.dataPlaneQueueStartedAt = null;
        return;
      }
      if (item.deadlineAt <= now) {
        this.dataPlaneSendQueue.shift();
        this.dataPlaneSendQueueBytes = Math.max(0, this.dataPlaneSendQueueBytes - item.estimatedBytes);
        this.recordDataPlaneSendItemDropped(item, now, 'drain_stale');
      } else if (!this.isLinkSendable()) {
        // Stop the drain and wait for reconnect. Telemetry only — no drop.
        recordServerLinkDataPlaneBackpressure({
          msgType: item.msgType,
          requestId: item.requestId,
          queueDepth: this.dataPlaneSendQueue.length,
          softCap: dataPlaneSendQueueSoftCap,
          hardCap: dataPlaneSendQueueHardCap,
          queueBytes: this.dataPlaneSendQueueBytes,
          maxQueueBytes: dataPlaneSendQueueMaxBytes,
          wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
          overflow: 0,
        });
        this.dataPlaneQueueStartedAt = this.dataPlaneSendQueue[0]?.enqueuedAt ?? null;
        return;
      } else if (!this.isDataPlaneSocketBelowWatermark()) {
        recordServerLinkDataPlaneBackpressure({
          msgType: item.msgType,
          requestId: item.requestId,
          reason: 'ws_high_water',
          queueDepth: this.dataPlaneSendQueue.length,
          queueBytes: this.dataPlaneSendQueueBytes,
          maxQueueBytes: dataPlaneSendQueueMaxBytes,
          wsBufferedAmount: this.ws?.bufferedAmount ?? 0,
          wsHighWaterBytes: dataPlaneWsHighWaterBytes,
          wsLowWaterBytes: dataPlaneWsLowWaterBytes,
          overflow: 0,
        });
        this.scheduleDataPlaneWatermarkRecheck();
        return;
      } else {
        const ok = this.trySend(item.msg, item.coreLaneToken);
        if (!ok) {
          // trySend failed despite the readyState check (race with close, or
          // a synchronous throw from `ws.send`). Keep the item and back off
          // — the WS close handler will eventually clear the socket and
          // `flushDataPlaneAfterReconnect()` will retry once it's back up.
          this.dataPlaneQueueStartedAt = this.dataPlaneSendQueue[0]?.enqueuedAt ?? null;
          return;
        }
        this.dataPlaneSendQueue.shift();
        this.dataPlaneSendQueueBytes = Math.max(0, this.dataPlaneSendQueueBytes - item.estimatedBytes);
      }
      if (this.dataPlaneSendQueue.length === 0) {
        this.dataPlaneQueueStartedAt = null;
        return;
      }
      this.dataPlaneQueueStartedAt = this.dataPlaneSendQueue[0]?.enqueuedAt ?? null;
      this.scheduleDataPlaneFlush();
    });
  }

  updateP2pWorkflowCapabilities(capabilities: readonly string[]): void {
    const next = [...new Set(capabilities)].sort();
    if (
      next.length === this.p2pWorkflowCapabilities.length &&
      next.every((capability, index) => capability === this.p2pWorkflowCapabilities[index])
    ) {
      return;
    }
    this.p2pWorkflowCapabilities = next;
    this.sendDaemonHello();
  }

  /**
   * Re-advertise capabilities after a runtime-conditional one changed — the
   * remote-desktop worker being installed, for example. The server keys the
   * feature off the advertised set, so an install that never re-advertises
   * leaves the daemon able to serve remote control but never asked to.
   */
  refreshDaemonCapabilities(): void {
    this.sendDaemonHello();
  }

  getP2pWorkflowCapabilities(): readonly string[] {
    return [...this.p2pWorkflowCapabilities];
  }

  getDaemonCapabilities(): readonly string[] {
    return [...new Set([
      ...this.p2pWorkflowCapabilities,
      ...DAEMON_STATIC_CAPABILITIES,
      ...(this.incognitoServerReady ? [SESSION_INCOGNITO_CAPABILITY] : []),
      ...directFileTransferDaemonCapabilities(isDirectFileTransferAvailable()),
      ...(isLiveControlP2pAvailable() ? [LIVE_CONTROL_P2P_CAPABILITY] : []),
      ...daemonRemoteDesktopCapabilities(),
    ])];
  }

  /**
   * Most recent `daemon.hello` epoch sent by this daemon. Bind context stores
   * this in `capabilitySnapshot.helloEpoch` so the projection records which
   * capability advertisement governed the run, instead of synthesising `0`.
   */
  getHelloEpoch(): number {
    return this.helloEpoch;
  }

  /**
   * Wall-clock timestamp (ms) of the most recent `daemon.hello`. Returns 0
   * when no hello has been sent yet (pre-`sendDaemonHello`).
   */
  getHelloSentAt(): number {
    return this.lastHelloSentAt;
  }

  private sendDaemonHello(): void {
    const sentAt = Date.now();
    this.helloEpoch++;
    this.lastHelloSentAt = sentAt;
    this.send({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: this.serverId,
      capabilities: this.getDaemonCapabilities(),
      timelineProtocolCapability: TIMELINE_PROTOCOL_CAPABILITY,
      timelineProtocolRevision: TIMELINE_PROTOCOL_REVISION,
      buildInfo: getDaemonBuildInfo() ?? undefined,
      helloEpoch: this.helloEpoch,
      sentAt,
    });
    // A reconnect/hello is a safe boundary for a worker release check. The
    // remote-desktop host itself defers while it has active connections.
    void refreshDaemonRemoteDesktop().catch(() => {});
  }

  /**
   * Count a content-bearing timeline event lost because the link was down.
   *
   * Periodically warns with the running total so a flapping link shows up in the
   * daemon log as an accumulating number instead of silence. The counter itself
   * is the durable signal; the log line is for humans reading `daemon.log`.
   */
  private recordTimelineDropWhileLinkDown(msg: unknown): void {
    if (messageTypeOf(msg) !== TIMELINE_MESSAGES.EVENT) return;
    const eventType = countableTimelineEventType((msg as { event?: unknown } | null)?.event);
    if (!eventType) return;
    incrementCounter(TIMELINE_DELIVERY_METRICS.DAEMON_LINK_DOWN_DROPPED, { eventType });
    this.timelineDropsWhileLinkDown += 1;
    const now = Date.now();
    if (now - this.lastTimelineDropLogAt < TIMELINE_DROP_LOG_THROTTLE_MS) return;
    this.lastTimelineDropLogAt = now;
    logger.warn({
      droppedTotal: this.timelineDropsWhileLinkDown,
      eventType,
      readyState: this.ws?.readyState ?? 'no-socket',
    }, 'ServerLink: dropped content-bearing timeline event while link was down (browser must heal via backfill)');
  }

  /** Total content-bearing timeline events dropped while the link was down. */
  get timelineDropCountWhileLinkDown(): number {
    return this.timelineDropsWhileLinkDown;
  }

  /** Reports whether the underlying WebSocket is currently OPEN. */
  isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /** Send a binary WebSocket frame (raw PTY data). Best-effort: no throw on disconnect. */
  sendBinary(data: Buffer): void {
    this.trySendBinary(data);
  }

  trySendBinary(data: Buffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      // TS7 models WebSocket BufferSource with an ArrayBuffer-backed view,
      // while Node's Buffer may also be backed by SharedArrayBuffer. Materialize
      // a plain Uint8Array so both runtimes and the native compiler agree.
      this.ws.send(Uint8Array.from(data));
      return true;
    } catch (err) {
      logger.warn({ err }, 'ServerLink: binary send failed');
      return false;
    }
  }

  /** Send a timeline event to connected browsers via the server relay. */
  sendTimelineEvent(event: TimelineEvent): void {
    try {
      this.send({ type: TIMELINE_MESSAGES.EVENT, event });
    } catch {
      // Not connected — timeline events are best-effort
    }
  }

  onMessage(handler: MessageHandler): void {
    this.handlers.push(handler);
  }

  /** Runs after the auth frame is queued on every initial/replacement socket. */
  onOpen(handler: () => void): void {
    this.openHandlers.push(handler);
  }

  onBinaryMessage(handler: BinaryMessageHandler): void {
    this.binaryHandlers.push(handler);
  }

  /** Request a fresh owner turn grant over the authenticated daemon WS when a stale owner trg_ token was invalidated. */
  requestOwnerTurnAuthorityRefresh(input: {
    sessionName: string;
    rootSessionName?: string;
    staleTokenHash?: string;
    timeoutMs?: number;
  }): Promise<TurnAuthorityRefreshResponseMessage> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
        requestId: '',
        ok: false,
        reason: 'ws_unavailable',
      });
    }
    const requestId = randomUUID();
    const generation = this.connectionGeneration;
    const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 2_500, 200), 10_000);
    return new Promise<TurnAuthorityRefreshResponseMessage>((resolve) => {
      const timer = setTimeout(() => {
        const current = this.pendingTurnAuthorityRefreshes.get(requestId);
        if (!current) return;
        this.pendingTurnAuthorityRefreshes.delete(requestId);
        resolve({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId,
          ok: false,
          reason: 'ws_timeout',
        });
      }, timeoutMs);
      timer.unref?.();
      this.pendingTurnAuthorityRefreshes.set(requestId, { generation, timer, resolve });
      const sent = this.sendIfSameConnection(generation, {
        type: DAEMON_MSG.TURN_AUTHORITY_REFRESH,
        requestId,
        sessionName: input.sessionName,
        ...(input.rootSessionName ? { rootSessionName: input.rootSessionName } : {}),
        ...(input.staleTokenHash ? { staleTokenHash: input.staleTokenHash } : {}),
      } satisfies TurnAuthorityRefreshRequestMessage);
      if (!sent) {
        clearTimeout(timer);
        this.pendingTurnAuthorityRefreshes.delete(requestId);
        resolve({
          type: DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK,
          requestId,
          ok: false,
          reason: 'ws_unavailable',
        });
      }
    });
  }

  disconnect(): void {
    clearServerLinkSecurity('explicit_disconnect');
    this.clearPendingTurnAuthorityRefreshes('ws_disconnected');
    cleanupTcpTunnelsForLink(this);
    void cleanupStagedTempFilesForLink(this).catch(() => {});
    this.stopping = true;
    this.stopHeartbeat();
    this.stopWatchdog();
    if (this.pongTimer) clearTimeout(this.pongTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.dataPlaneDrainTimer) {
      clearTimeout(this.dataPlaneDrainTimer);
      this.dataPlaneDrainTimer = undefined;
    }
    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = undefined;
    }
    this.ws?.close();
    this.ws = null;
  }

  private startHeartbeat(workerOwnsHeartbeat = false): void {
    // Runs for the lifetime of a connection so silence checks can tell a real
    // server outage from the daemon's own event-loop stalls.
    this.startLoopProbe();
    if (!workerOwnsHeartbeat) this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        const now = Date.now();
        if (this.heartbeatAckTimedOut(now)) {
          this.forceReconnect('heartbeat_ack_timeout');
          return;
        }
        const silenceMs = this.getOpenSocketSilenceMs(now);
        if (silenceMs > SILENT_CONNECTION_RECYCLE_MS) {
          this.recycleSilentConnection('heartbeat_silent_connection', silenceMs);
          return;
        }
        const heartbeatSentAt = Date.now();
        const sent = this.trySend({
          type: 'heartbeat',
          daemonVersion: this.daemonVersion,
          ...collectSystemStats(),
          [CLOCK_SYNC_FIELD.SENT_AT]: heartbeatSentAt,
        });
        if (sent) this.trackHeartbeatSent(heartbeatSentAt);
        this.recordRuntimeLinkStatus({
          state: sent ? 'connected' : 'disconnected',
          lastHeartbeatSentAt: now,
          ...(sent ? {} : { lastSendFailedAt: now, lastError: 'heartbeat_send_failed' }),
        }, 10_000);
      }
    }, HEARTBEAT_MS);
    // Warm the disk-usage cache so the first stats message already carries it.
    void refreshDiskUsage();
    // Stats updates more frequently than heartbeat
    this.statsTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.send({ type: 'daemon.stats', daemonVersion: this.daemonVersion, ...collectSystemStats() });
      }
    }, STATS_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; }
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = undefined; }
    this.stopLoopProbe();
  }

  /** Watchdog: periodically verifies the connection is truly alive.
   *  A short missed-ack window is tolerated because the worker can update
   *  heartbeat state without returning a timely heartbeat_ack under load. */
  private startWatchdog(workerOwnsHeartbeat = false): void {
    if (workerOwnsHeartbeat) return;
    this.watchdogTimer = setInterval(() => {
      if (this.stopping) return;

      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        // Not connected — force reconnect if not already scheduled
        logger.warn('ServerLink watchdog: not connected, forcing reconnect');
        this.forceReconnect();
        return;
      }

      // Use the stall-aware silence (returns 0 during/just-after a local
      // event-loop freeze) so a busy daemon doesn't force-reconnect a healthy
      // socket it simply couldn't read from.
      const silenceMs = this.getOpenSocketSilenceMs();
      if (this.heartbeatAckTimedOut()) {
        logger.warn('ServerLink watchdog: heartbeat ack timeout, forcing reconnect');
        this.forceReconnect('heartbeat_ack_timeout');
        return;
      }
      if (silenceMs > SILENT_CONNECTION_RECYCLE_MS) {
        // Haven't received anything for heartbeat interval + timeout — dead connection
        logger.warn({ silenceMs }, 'ServerLink watchdog: connection silent, forcing reconnect');
        this.forceReconnect('watchdog_silent_connection');
        return;
      }
    }, WATCHDOG_MS);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) { clearInterval(this.watchdogTimer); this.watchdogTimer = undefined; }
  }

  private getOpenSocketSilenceMs(now = Date.now()): number {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return 0;
    if (this.lastPong <= 0) return 0;
    // If the event-loop probe is itself overdue, the daemon is mid- or
    // just-out-of a local stall and could not read inbound frames — the
    // silence is ours, not the server's. Report none so the silence-based
    // reconnects stand down; the probe resets `lastPong` on recovery, so
    // genuine server silence is still caught on the next clean interval.
    if (this.lastLoopProbeAt > 0 && now - this.lastLoopProbeAt > LOOP_PROBE_MS + EVENT_LOOP_STALL_THRESHOLD_MS) {
      return 0;
    }
    return Math.max(0, now - this.lastPong);
  }

  /** True when the oldest heartbeat sent on a clean event loop has no
   * application-level acknowledgement within the bounded proof window.
   * Never applies until this connection has shown it sends heartbeat_ack at
   * all -- a server that only ever answers with a ws pong would otherwise
   * accumulate unacked heartbeats forever and be force-reconnected roughly
   * every heartbeat interval, even though it is perfectly healthy. Such a
   * connection still gets reconnected on a truly dead link via the
   * silence/pong-based watchdog check next to this one. */
  private heartbeatAckTimedOut(now = Date.now()): boolean {
    if (!this.hasReceivedHeartbeatAck) return false;
    if (this.lastLoopProbeAt > 0 && now - this.lastLoopProbeAt > LOOP_PROBE_MS + EVENT_LOOP_STALL_THRESHOLD_MS) {
      return false;
    }
    const oldestUnacked = this.unackedHeartbeatSentAts[0];
    return oldestUnacked !== undefined && now - oldestUnacked > HEARTBEAT_ACK_TIMEOUT_MS;
  }

  /** Lightweight ticker that detects event-loop freezes (see LOOP_PROBE_MS). */
  private startLoopProbe(): void {
    this.stopLoopProbe();
    this.lastLoopProbeAt = Date.now();
    this.loopProbeTimer = setInterval(() => {
      const now = Date.now();
      const prev = this.lastLoopProbeAt;
      this.lastLoopProbeAt = now;
      if (prev <= 0) return;
      const drift = now - prev - LOOP_PROBE_MS;
      const coreLane = this.ws instanceof CoreLaneSocket ? this.ws : null;
      coreLane?.updateMainLag(Math.max(0, drift));
      if (coreLane && this.authorizedSessionsProvider) {
        try { coreLane.updateAuthorizedSessions(this.authorizedSessionsProvider()); } catch { /* session store may be mid-shutdown */ }
      }
      if (drift > EVENT_LOOP_STALL_THRESHOLD_MS && this.lastPong > 0) {
        // The loop was frozen for ~drift ms; inbound couldn't be read. Don't let
        // that window count as server silence — reset the proof baseline so the
        // next interval judges fresh, post-recovery liveness instead of
        // force-reconnecting a healthy socket.
        this.lastPong = now;
        logger.warn({ driftMs: drift }, 'ServerLink: event-loop stall detected — deferring silence-based reconnect');
        const configuredRestartMs = Number(process.env.IMCODES_CORE_LANE_STALL_RESTART_MS
          ?? CORE_LANE_STALL_RESTART_DEFAULT_MS);
        if (!this.mainStallRestartIssued
          && !process.env.VITEST
          && Number.isFinite(configuredRestartMs)
          && configuredRestartMs > 0
          && drift >= configuredRestartMs) {
          this.mainStallRestartIssued = true;
          logger.error({ driftMs: drift, restartAfterMs: configuredRestartMs },
            'ServerLink: prolonged main-thread stall — requesting controlled daemon restart');
          this.recordRuntimeLinkStatus({
            state: 'disconnected',
            lastDisconnectedAt: now,
            lastError: `main_event_loop_stall:${Math.trunc(drift)}ms`,
          });
          // SIGTERM is the existing lifecycle/supervisor restart path. The
          // guard prevents a second signal during the same stall.
          process.kill(process.pid, 'SIGTERM');
        }
      }
    }, LOOP_PROBE_MS);
    try { (this.loopProbeTimer as { unref?: () => void }).unref?.(); } catch { /* ignore */ }
  }

  private stopLoopProbe(): void {
    if (this.loopProbeTimer) { clearInterval(this.loopProbeTimer); this.loopProbeTimer = undefined; }
    this.lastLoopProbeAt = 0;
  }

  /**
   * Deterministic fault injection for the isolated core-lane matrix. It is
   * deliberately gated to test daemons and never runs in a normal build.
   * The worker heartbeat continues while this thread is blocked, allowing the
   * browser/server evidence to prove that liveness and control ACKs stay off
   * the main event loop.
   */
  private scheduleTestMainThreadBlock(): void {
    if (this.testMainThreadBlockScheduled) return;
    if (process.env.NODE_ENV !== 'test' && process.env.IMCODES_TEST_DAEMON !== '1') return;
    const blockMs = Number(process.env.IMCODES_CORE_LANE_TEST_BLOCK_MS ?? 0);
    if (!Number.isFinite(blockMs) || blockMs <= 0) return;
    this.testMainThreadBlockScheduled = true;
    const blockControlFile = process.env.IMCODES_CORE_LANE_TEST_BLOCK_CONTROL_FILE;
    const blockMarkerFile = process.env.IMCODES_CORE_LANE_TEST_BLOCK_MARKER_FILE
      ?? (blockControlFile ? `${blockControlFile}.marker` : undefined);
    const block = () => {
      runCoreLaneTestBlock({ blockMs, blockMarkerFile, pid: process.pid, logger });
    };
    if (blockControlFile) {
      const poll = setInterval(() => {
        try {
          if (!fs.existsSync(blockControlFile)) return;
          fs.unlinkSync(blockControlFile);
          clearInterval(poll);
          block();
        } catch (error) {
          logger.error({ error, blockControlFile }, 'Core-lane test fault: control-file poll failed');
        }
      }, 25);
      try { (poll as { unref?: () => void }).unref?.(); } catch { /* test timer */ }
      return;
    }
    const delayMs = Math.max(0, Number(process.env.IMCODES_CORE_LANE_TEST_BLOCK_AFTER_MS ?? 5_000));
    const timer = setTimeout(block, delayMs);
    try { (timer as { unref?: () => void }).unref?.(); } catch { /* test timer */ }
  }

  private recycleSilentConnection(reason: string, silenceMs: number): void {
    logger.warn({ silenceMs, reason }, 'ServerLink: open socket has no inbound proof, forcing reconnect');
    this.forceReconnect(reason);
  }

  private inForceReconnect = false;

  /** Kill current connection and force immediate reconnect */
  forceReconnect(reason = 'watchdog_forced_reconnect'): void {
    if (this.inForceReconnect) return;
    this.inForceReconnect = true;
    try {
      clearServerLinkSecurity(reason);
      cleanupTcpTunnelsForLink(this);
      void cleanupStagedTempFilesForLink(this).catch(() => {});
      this.stopHeartbeat();
      this.stopWatchdog();
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
      this.reconnecting = false;
      // Force-close existing socket (will trigger close event, but we handle reconnect ourselves)
      try { this.ws?.close(); } catch { /* ignore */ }
      this.ws = null;
      this.recordRuntimeLinkStatus({
        state: 'disconnected',
        lastDisconnectedAt: Date.now(),
        lastError: reason,
      });
      // Reset backoff for forced reconnects — we want to come back fast
      this.backoffMs = INITIAL_BACKOFF_MS;
      this.scheduleReconnect();
    } finally {
      this.inForceReconnect = false;
    }
  }

  private scheduleReconnect(): void {
    // Prevent double scheduling from error+close firing in sequence
    if (this.reconnecting) return;
    this.reconnecting = true;
    // Audit fix (94b9b837-822 / A6) — apply ±20% jitter to the
    // scheduled delay so multiple daemons behind one NAT don't all
    // fire on the same millisecond. `Math.max(0, …)` guards against
    // a negative jittered delay if the ratio config ever goes wild.
    const jitterMultiplier = 1 + (Math.random() - 0.5) * RECONNECT_JITTER_RATIO;
    const delayMs = Math.max(0, Math.round(this.backoffMs * jitterMultiplier));
    logger.info({ backoffMs: this.backoffMs, delayMs }, 'ServerLink: scheduling reconnect');
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.connect();
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    }, delayMs);
  }

  /** Exposed for tests only — do NOT call in production paths. */
  __backoffMsForTests(): number { return this.backoffMs; }

  private recordRuntimeLinkStatus(
    update: Parameters<typeof recordDaemonServerLinkStatus>[0],
    minIntervalMs = 0,
  ): void {
    const now = update.nowMs ?? Date.now();
    if (minIntervalMs > 0 && now - this.lastRuntimeLinkStatusWriteAt < minIntervalMs) return;
    this.lastRuntimeLinkStatusWriteAt = now;
    recordDaemonServerLinkStatus({
      ...update,
      nowMs: now,
      version: this.daemonVersion,
      workerUrl: update.workerUrl ?? this.workerUrl,
      serverId: update.serverId ?? this.serverId,
    });
  }
}
