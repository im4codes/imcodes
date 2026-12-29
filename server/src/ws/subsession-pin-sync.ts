/**
 * Server-side sync & broadcast helper for sub-session Pin (`transportConfig.pinned`).
 *
 * Extracted from `server/src/ws/bridge.ts` to obey the mega-file shrink-only rule.
 * - Handles daemon -> server `subsession.pin_sync` (from MCP `session_pin`).
 * - Handles browser -> server `subsession.update_transport_config` strictly for
 *   incognito sub-sessions using `sendToDaemonDirect` (no offline queue replay).
 * - Commits incognito pin metadata and broadcasts `ok: true` ONLY after receiving
 *   a matching `subsession.pin_ack` from the daemon (`handleDaemonSubSessionPinAck`).
 */
import { randomUUID } from 'node:crypto';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import { NODE_ROLE, type NodeRole } from '../../../shared/remote-exec.js';
import { SUBSESSION_NAME_PREFIX } from '../../../shared/task-pair.js';
import {
  SUBSESSION_PIN_WIRE_MSG,
  SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY,
  isSubSessionPinned,
  patchTransportConfigPinned,
} from '../../../shared/subsession-pin.js';
import type { Database } from '../db/client.js';
import { patchSubSessionPinned } from '../db/queries.js';
import logger from '../util/logger.js';

export interface SubSessionPinSyncHost {
  db: Database | null;
  serverId: string;
  daemonNodeRole?: NodeRole | null;
  /** Current daemon WebSocket connection generation (isolates ACKs across reconnects). */
  daemonGeneration?: number;
  /** Per-host pending incognito pin map (owned by WsBridge instance in production). */
  pendingIncognitoPins?: Map<string, PendingIncognitoPin>;
  incognitoSessions: Set<string>;
  incognitoSubSessionMetadata: Map<string, Record<string, unknown>>;
  runSerializedSessionDbMutation: <T>(sessionName: string, fn: () => Promise<T>) => Promise<T>;
  sendToDaemon: (payload: string) => boolean | void;
  /** Non-queueing direct send (never pushes to offline replay queue). */
  sendToDaemonDirect?: (payload: string) => boolean;
  broadcastToBrowsers: (payload: string) => void;
}

export interface PendingIncognitoPin {
  serverId: string;
  daemonGeneration?: number;
  relayOpId: string;
  clientOpId: string;
  subId: string;
  sessionName: string;
  pinned: boolean;
  nextConfig: Record<string, unknown> | null;
  requestSeq: number;
  createdAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingIncognitoSeqState {
  nextSeq: number;
  lastCommittedSeq: Map<string, number>;
}

const PENDING_INCOGNITO_PIN_LIMIT = 200;
const PENDING_INCOGNITO_PIN_TTL_MS = 15_000;
let fallbackPendingByHost = new WeakMap<SubSessionPinSyncHost, Map<string, PendingIncognitoPin>>();
let seqStateByPendingMap = new WeakMap<Map<string, PendingIncognitoPin>, PendingIncognitoSeqState>();

function getPendingIncognitoPinMap(host: SubSessionPinSyncHost): Map<string, PendingIncognitoPin> {
  if (host.pendingIncognitoPins) return host.pendingIncognitoPins;
  let map = fallbackPendingByHost.get(host);
  if (!map) {
    map = new Map<string, PendingIncognitoPin>();
    fallbackPendingByHost.set(host, map);
  }
  return map;
}

function getPendingIncognitoSeqState(pendingMap: Map<string, PendingIncognitoPin>): PendingIncognitoSeqState {
  let state = seqStateByPendingMap.get(pendingMap);
  if (!state) {
    state = { nextSeq: 0, lastCommittedSeq: new Map<string, number>() };
    seqStateByPendingMap.set(pendingMap, state);
  }
  return state;
}

function broadcastUnappliedIncognitoFailure(
  host: SubSessionPinSyncHost,
  params: { subId: string; sessionName: string; error: string; pinOpId?: string },
): void {
  host.broadcastToBrowsers(JSON.stringify({
    type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
    id: params.subId,
    sessionName: params.sessionName,
    incognito: true,
    ok: false,
    applied: false,
    error: params.error,
    ...(params.pinOpId ? { pinOpId: params.pinOpId } : {}),
  }));
}

function clearPendingEntryTimer(entry: PendingIncognitoPin | undefined): void {
  if (entry?.timer) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
}

export function clearPendingIncognitoPinsForHost(
  host: SubSessionPinSyncHost,
  reason = 'daemon_disconnected',
  generation?: number,
): number {
  const map = host.pendingIncognitoPins ?? fallbackPendingByHost.get(host);
  if (!map || map.size === 0) return 0;
  let cleared = 0;
  for (const [relayOpId, entry] of [...map.entries()]) {
    if (generation !== undefined && entry.daemonGeneration !== undefined && entry.daemonGeneration !== generation) {
      continue;
    }
    clearPendingEntryTimer(entry);
    map.delete(relayOpId);
    cleared += 1;
    broadcastUnappliedIncognitoFailure(host, {
      subId: entry.subId,
      sessionName: entry.sessionName,
      error: reason,
      pinOpId: entry.clientOpId,
    });
  }
  return cleared;
}

export function resetPendingIncognitoPinsForTests(): void {
  fallbackPendingByHost = new WeakMap<SubSessionPinSyncHost, Map<string, PendingIncognitoPin>>();
  seqStateByPendingMap = new WeakMap<Map<string, PendingIncognitoPin>, PendingIncognitoSeqState>();
}

function parseTransportConfig(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  let value: unknown = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function resolveSubIdAndSessionName(msg: Record<string, unknown>): { subId: string; sessionName: string } | null {
  const rawName = typeof msg.sessionName === 'string' ? msg.sessionName.trim() : '';
  const rawId = typeof msg.id === 'string' ? msg.id.trim() : '';
  if (rawName && rawName.startsWith(SUBSESSION_NAME_PREFIX)) {
    const subId = rawId || rawName.slice(SUBSESSION_NAME_PREFIX.length);
    return subId ? { subId, sessionName: rawName } : null;
  }
  if (rawId) {
    const subId = rawId.startsWith(SUBSESSION_NAME_PREFIX) ? rawId.slice(SUBSESSION_NAME_PREFIX.length) : rawId;
    return subId ? { subId, sessionName: `${SUBSESSION_NAME_PREFIX}${subId}` } : null;
  }
  return null;
}

export function handleDaemonSubSessionPinSync(
  host: SubSessionPinSyncHost,
  msg: Record<string, unknown>,
): boolean {
  if (msg.type !== SUBSESSION_PIN_WIRE_MSG.SYNC) return false;
  if (host.daemonNodeRole === NODE_ROLE.CONTROLLED) return true;
  if (typeof msg.pinned !== 'boolean') return true;
  const resolved = resolveSubIdAndSessionName(msg);
  if (!resolved) return true;

  const { subId, sessionName } = resolved;
  const pinned = msg.pinned;
  const pinOpId = typeof msg.opId === 'string' && msg.opId ? msg.opId : undefined;
  const pinInstanceId = typeof msg.instanceId === 'string' && msg.instanceId ? msg.instanceId : undefined;
  const echoIds = {
    ...(pinOpId ? { pinOpId } : {}),
    ...(pinInstanceId ? { pinInstanceId } : {}),
  };

  // Incognito sub-sessions stay strictly in memory with zero PostgreSQL writes.
  if (host.incognitoSessions.has(sessionName)) {
    const existingMeta = host.incognitoSubSessionMetadata.get(sessionName);
    const nextConfig = patchTransportConfigPinned(existingMeta?.transportConfig, pinned) ?? null;
    if (existingMeta) {
      host.incognitoSubSessionMetadata.set(sessionName, {
        ...existingMeta,
        transportConfig: nextConfig,
      });
    }
    try {
      host.sendToDaemon(JSON.stringify({
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName,
        transportConfig: nextConfig,
        ...echoIds,
      }));
    } catch (err) {
      logger.warn({ err, serverId: host.serverId, sessionName }, 'Failed to echo incognito pin state to daemon');
    }
    host.broadcastToBrowsers(JSON.stringify({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: subId,
      sessionName,
      pinned,
      transportConfig: nextConfig,
      incognito: true,
    }));
    return true;
  }

  if (!host.db) return true;
  const db = host.db;
  void host.runSerializedSessionDbMutation(sessionName, async () => {
    const updateRes = await patchSubSessionPinned(db, subId, host.serverId, pinned);
    if (!updateRes.updated) return;
    const version = updateRes.transportConfigVersion;
    const wireConfig = updateRes.transportConfig !== undefined
      ? updateRes.transportConfig
      : (pinned ? { [SUBSESSION_PINNED_TRANSPORT_CONFIG_KEY]: true } : null);
    try {
      host.sendToDaemon(JSON.stringify({
        type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
        sessionName,
        transportConfig: wireConfig,
        ...(version !== undefined ? { configVersion: version } : {}),
        ...echoIds,
      }));
    } catch (err) {
      logger.warn({ err, serverId: host.serverId, sessionName }, 'Failed to echo committed pin configVersion to daemon');
    }
    host.broadcastToBrowsers(JSON.stringify({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: subId,
      sessionName,
      pinned,
      transportConfig: wireConfig,
      ...(version !== undefined ? { transportConfigVersion: version } : {}),
    }));
  }).catch((err) => {
    logger.warn({ err, serverId: host.serverId, sessionName }, 'Failed to persist subsession.pin_sync');
  });
  return true;
}

/**
 * Handle browser-originated `subsession.update_transport_config` strictly for
 * incognito sub-sessions (normal sub-sessions go through authenticated HTTP PATCH).
 * Uses `sendToDaemonDirect` (no offline replay queue) and waits for daemon
 * `subsession.pin_ack` before mutating metadata or broadcasting `ok: true`.
 */
export function handleBrowserIncognitoTransportConfigUpdate(
  host: SubSessionPinSyncHost,
  msg: Record<string, unknown>,
  options: { isShareActor: boolean },
): boolean {
  if (msg.type !== DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG) return false;
  const resolved = resolveSubIdAndSessionName(msg);
  if (!resolved || !host.incognitoSessions.has(resolved.sessionName)) return false;
  if (options.isShareActor) return true;

  const { subId, sessionName } = resolved;
  const pinOpId = typeof msg.pinOpId === 'string' && msg.pinOpId ? msg.pinOpId : undefined;
  const explicitPinned = typeof msg.pinned === 'boolean' ? msg.pinned : undefined;
  const isExplicitPin = explicitPinned !== undefined;
  const relayOpId = pinOpId ? `srv_pin_${randomUUID()}` : undefined;
  const existingMeta = host.incognitoSubSessionMetadata.get(sessionName);
  const prevConfig = (existingMeta?.transportConfig as Record<string, unknown> | null | undefined) ?? null;
  const nextConfig = explicitPinned !== undefined
    ? (patchTransportConfigPinned(prevConfig, explicitPinned) ?? null)
    : (parseTransportConfig(msg.transportConfig) ?? null);
  const pinned: boolean = explicitPinned !== undefined
    ? explicitPinned
    : isSubSessionPinned({ transportConfig: nextConfig });

  const payload = JSON.stringify({
    type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
    sessionName,
    transportConfig: nextConfig,
    incognito: true,
    ...(isExplicitPin ? { pinExplicit: true } : {}),
    ...(relayOpId ? { pinOpId: relayOpId } : {}),
  });

  let relayed = false;
  try {
    const res = host.sendToDaemonDirect
      ? host.sendToDaemonDirect(payload)
      : host.sendToDaemon(payload);
    relayed = res !== false;
  } catch (err) {
    logger.warn({ err, serverId: host.serverId, sessionName }, 'Failed direct incognito transportConfig relay to daemon');
    relayed = false;
  }

  if (!relayed) {
    broadcastUnappliedIncognitoFailure(host, {
      subId,
      sessionName,
      error: 'daemon_unavailable',
      ...(pinOpId ? { pinOpId } : {}),
    });
    return true;
  }

  if (pinOpId && relayOpId) {
    const pendingMap = getPendingIncognitoPinMap(host);
    const seqState = getPendingIncognitoSeqState(pendingMap);
    const requestSeq = ++seqState.nextSeq;
    const entry: PendingIncognitoPin = {
      serverId: host.serverId,
      ...(host.daemonGeneration !== undefined ? { daemonGeneration: host.daemonGeneration } : {}),
      relayOpId,
      clientOpId: pinOpId,
      subId,
      sessionName,
      pinned,
      nextConfig,
      requestSeq,
      createdAt: Date.now(),
    };
    const timer = setTimeout(() => {
      const current = pendingMap.get(relayOpId);
      if (current !== entry) return;
      pendingMap.delete(relayOpId);
      broadcastUnappliedIncognitoFailure(host, {
        subId: entry.subId,
        sessionName: entry.sessionName,
        error: 'pin_ack_timeout',
        pinOpId: entry.clientOpId,
      });
    }, PENDING_INCOGNITO_PIN_TTL_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    entry.timer = timer;
    pendingMap.set(relayOpId, entry);
    while (pendingMap.size > PENDING_INCOGNITO_PIN_LIMIT) {
      const oldestKey = pendingMap.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      clearPendingEntryTimer(pendingMap.get(oldestKey));
      pendingMap.delete(oldestKey);
    }
    return true;
  }

  if (existingMeta) {
    host.incognitoSubSessionMetadata.set(sessionName, {
      ...existingMeta,
      transportConfig: nextConfig,
    });
  }
  host.broadcastToBrowsers(JSON.stringify({
    type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
    id: subId,
    sessionName,
    pinned,
    transportConfig: nextConfig,
    incognito: true,
    ok: true,
  }));
  return true;
}

/**
 * Complete a pending browser-originated incognito pin update ONLY after the
 * daemon confirms it applied (or rejected) the matching `pinOpId`.
 */
export function handleDaemonSubSessionPinAck(
  host: SubSessionPinSyncHost,
  msg: Record<string, unknown>,
): boolean {
  if (msg.type !== SUBSESSION_PIN_WIRE_MSG.ACK) return false;
  const relayOpId = typeof msg.pinOpId === 'string' && msg.pinOpId ? msg.pinOpId : '';
  if (!relayOpId) return true;
  const pendingMap = host.pendingIncognitoPins ?? fallbackPendingByHost.get(host);
  if (!pendingMap) return true;
  const pending = pendingMap.get(relayOpId);
  if (!pending) return true;

  // Verify host, connection generation, and session identity BEFORE deleting or broadcasting.
  if (pending.serverId !== host.serverId) return true;
  if (
    pending.daemonGeneration !== undefined
    && host.daemonGeneration !== undefined
    && pending.daemonGeneration !== host.daemonGeneration
  ) {
    clearPendingEntryTimer(pending);
    pendingMap.delete(relayOpId);
    return true;
  }
  const resolved = resolveSubIdAndSessionName(msg);
  if (!resolved || resolved.sessionName !== pending.sessionName || resolved.subId !== pending.subId) {
    return true;
  }

  clearPendingEntryTimer(pending);
  pendingMap.delete(relayOpId);

  if (msg.ok === true) {
    const seqState = getPendingIncognitoSeqState(pendingMap);
    const lastCommitted = seqState.lastCommittedSeq.get(pending.sessionName) ?? 0;
    if (pending.requestSeq < lastCommitted) {
      // Stale applied ACK from an older request must not overwrite a newer committed value.
      return true;
    }
    seqState.lastCommittedSeq.set(pending.sessionName, pending.requestSeq);
    const existingMeta = host.incognitoSubSessionMetadata.get(pending.sessionName);
    const committedConfig = msg.transportConfig !== undefined
      ? (parseTransportConfig(msg.transportConfig) ?? null)
      : pending.nextConfig;
    const committedPinned = typeof msg.pinned === 'boolean'
      ? msg.pinned
      : isSubSessionPinned({ transportConfig: committedConfig });
    if (existingMeta) {
      host.incognitoSubSessionMetadata.set(pending.sessionName, {
        ...existingMeta,
        transportConfig: committedConfig,
      });
    }
    const matched = committedPinned === pending.pinned;
    host.broadcastToBrowsers(JSON.stringify({
      type: SUBSESSION_PIN_WIRE_MSG.UPDATED,
      id: pending.subId,
      sessionName: pending.sessionName,
      pinned: committedPinned,
      transportConfig: committedConfig,
      incognito: true,
      applied: true,
      ok: matched,
      ...(matched ? {} : { error: 'pin_state_mismatch' }),
      pinOpId: pending.clientOpId,
    }));
    return true;
  }

  broadcastUnappliedIncognitoFailure(host, {
    subId: pending.subId,
    sessionName: pending.sessionName,
    error: typeof msg.error === 'string' && msg.error ? msg.error : 'daemon_rejected',
    pinOpId: pending.clientOpId,
  });
  return true;
}
