/**
 * Shared daemon helper for pinning/unpinning a sub-session (`transportConfig.pinned`).
 *
 * Persists immediately to daemon SQLite and emits a dedicated
 * `subsession.pin_sync` frame to the Server so PostgreSQL atomically merges
 * `pinned` without being clobbered by generic `subsession.sync` (which
 * intentionally preserves `sub_sessions.transport_config` on conflict).
 *
 * Authorization:
 * - A sub-session may only pin or unpin itself.
 * - Cross-session pin/unpin requires a non-clone Brain (`caller.role === 'brain'`)
 *   in the same effective project. Non-Brain project workers (e.g. an auto-fix
 *   `deck_<project>_w1` without `parentSession`) are rejected.
 *
 * Reliability:
 * - Each pending mutation is bound to `(sessionName, instanceId, opId, pinned)`.
 * - Only a server echo carrying the matching `pinOpId` (and matching `instanceId`
 *   when present) clears the pending entry; older echoes or ordinary config
 *   pushes keep the latest local `pinned` intent and pending retry intact.
 * - Reconnects (`flushPendingSubSessionPinSyncs`) replay only entries whose live
 *   session still matches `instanceId` and is not stopped.
 */
import { randomUUID } from 'node:crypto';
import { isSubSessionRecord } from '../../shared/agent-types.js';
import { resolveEffectiveProjectName } from '../../shared/session-scope.js';
import { SUBSESSION_NAME_PREFIX } from '../../shared/task-pair.js';
import {
  SESSION_PIN_ERROR,
  SUBSESSION_PIN_WIRE_MSG,
  isSubSessionPinned,
  normalizeSubSessionPinInput,
  patchTransportConfigPinned,
  type SubSessionPinActivePair,
  type SubSessionPinResponse,
} from '../../shared/subsession-pin.js';
import { getSession, listSessions, upsertSession, type SessionRecord } from '../store/session-store.js';
import { persistSessionRecord } from '../agent/session-manager.js';
import { getActiveServerLink, type ActiveServerLink } from './active-server-link.js';
import { getTaskPairStore } from './task-pairs/store.js';
import logger from '../util/logger.js';

export interface SetSubSessionPinDeps {
  getSession?: (name: string) => SessionRecord | undefined;
  listSessions?: () => SessionRecord[];
  upsertSession?: (record: SessionRecord) => void;
  persistSession?: (record: SessionRecord, name: string) => void;
  serverLink?: ActiveServerLink | null;
  getActivePairs?: (sessionName: string) => SubSessionPinActivePair[];
  now?: () => number;
}

export interface SetSubSessionPinInput {
  callerName?: string;
  target?: string;
  pinned: unknown;
}

export interface PendingPinSync {
  id: string;
  sessionName: string;
  instanceId?: string;
  opId: string;
  pinned: boolean;
  updatedAt: number;
  seq: number;
}

const PENDING_PIN_SYNC_LIMIT = 500;
const pendingPinSyncs = new Map<string, PendingPinSync>();
let pendingPinSeq = 0;

function subIdOf(sessionName: string): string {
  return sessionName.startsWith(SUBSESSION_NAME_PREFIX)
    ? sessionName.slice(SUBSESSION_NAME_PREFIX.length)
    : sessionName;
}

function deliverPinSync(link: ActiveServerLink, entry: PendingPinSync): boolean {
  if (link.isConnected && !link.isConnected()) return false;
  const frame = {
    type: SUBSESSION_PIN_WIRE_MSG.SYNC,
    id: entry.id,
    sessionName: entry.sessionName,
    ...(entry.instanceId ? { instanceId: entry.instanceId } : {}),
    opId: entry.opId,
    pinned: entry.pinned,
    updatedAt: entry.updatedAt,
    seq: entry.seq,
  };
  try {
    if (link.trySend) return link.trySend(frame);
    link.send(frame);
    return true;
  } catch (err) {
    logger.warn({ err, sessionName: entry.sessionName }, 'session_pin: failed to emit server sync');
    return false;
  }
}

function rememberPendingPinSync(entry: PendingPinSync): void {
  pendingPinSyncs.delete(entry.sessionName);
  pendingPinSyncs.set(entry.sessionName, entry);
  while (pendingPinSyncs.size > PENDING_PIN_SYNC_LIMIT) {
    const oldest = pendingPinSyncs.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    pendingPinSyncs.delete(oldest);
  }
}

export function getPendingSubSessionPinSync(sessionName: string): Readonly<PendingPinSync> | undefined {
  return pendingPinSyncs.get(sessionName);
}

/**
 * Clear a pending pin sync ONLY when the server echoed the exact matching
 * `pinOpId` (and matching `instanceId` when present). Older echoes or unrelated
 * `subsession.update_transport_config` pushes NEVER clear newer pending intent.
 */
export function acknowledgeSubSessionPinSync(
  sessionName: string,
  echoOpId: string | undefined,
  currentInstanceId?: string,
  echoInstanceId?: string,
): boolean {
  const pending = pendingPinSyncs.get(sessionName);
  if (!pending) return false;
  if (!echoOpId || echoOpId !== pending.opId) return false;
  if (pending.instanceId && echoInstanceId && echoInstanceId !== pending.instanceId) return false;
  if (pending.instanceId && currentInstanceId && currentInstanceId !== pending.instanceId) return false;
  pendingPinSyncs.delete(sessionName);
  return true;
}

/**
 * Drop a pending pin sync unconditionally (e.g. superseded by an explicit Web
 * `PATCH { pinned }` command or when the live session instance was replaced).
 */
export function discardPendingSubSessionPinSync(sessionName: string): boolean {
  return pendingPinSyncs.delete(sessionName);
}

export function flushPendingSubSessionPinSyncs(
  link: ActiveServerLink | null = getActiveServerLink(),
  lookup: (name: string) => SessionRecord | undefined = getSession,
): number {
  if (!link) return 0;
  let sent = 0;
  for (const [name, entry] of [...pendingPinSyncs.entries()]) {
    const live = lookup(name);
    if (!live || live.state === 'stopped' || (entry.instanceId && live.sessionInstanceId && live.sessionInstanceId !== entry.instanceId)) {
      pendingPinSyncs.delete(name);
      continue;
    }
    if (!deliverPinSync(link, entry)) break;
    sent += 1;
  }
  return sent;
}

export function resetPendingSubSessionPinSyncsForTests(): void {
  pendingPinSyncs.clear();
  pendingPinSeq = 0;
}

function defaultGetActivePairs(sessionName: string): SubSessionPinActivePair[] {
  try {
    return getTaskPairStore()
      .pairsForSession(sessionName)
      .filter((pair) => pair.state.executor === sessionName || pair.state.auditor === sessionName)
      .map((pair) => ({
        taskId: pair.state.taskId,
        role: pair.state.executor === sessionName ? 'executor' : 'auditor',
        status: pair.state.status,
      }));
  } catch {
    return [];
  }
}

export async function setSubSessionPinOnDaemon(
  input: SetSubSessionPinInput,
  deps: SetSubSessionPinDeps = {},
): Promise<SubSessionPinResponse> {
  const normalized = normalizeSubSessionPinInput({
    target: input.target,
    pinned: input.pinned,
  });
  if (!normalized.ok) {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.INVALID_REQUEST,
      message: normalized.error,
    };
  }
  const callerName = typeof input.callerName === 'string' ? input.callerName.trim() : '';
  const targetName = normalized.value.target || callerName;
  if (!targetName) {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.INVALID_REQUEST,
      message: 'target sub-session name is required',
    };
  }

  const lookup = deps.getSession ?? getSession;
  const caller = callerName ? lookup(callerName) : undefined;
  if (!caller || caller.state === 'stopped') {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN,
      message: 'Caller session is unavailable',
    };
  }
  if (caller.executionCloneMetadata) {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN,
      message: 'Execution clones cannot invoke session_pin',
    };
  }
  const target = lookup(targetName);
  if (!target || target.state === 'stopped') {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.SESSION_NOT_FOUND,
      message: `Session not found or stopped: ${targetName}`,
    };
  }
  if (!isSubSessionRecord(target) || target.role === 'brain') {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.NOT_SUBSESSION,
      message: `Only sub-sessions can be pinned with session_pin: ${targetName}`,
    };
  }
  if (target.executionCloneMetadata) {
    return {
      ok: false,
      error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN,
      message: 'Execution clones cannot be pinned with session_pin',
    };
  }

  const callerIsSub = isSubSessionRecord(caller);
  if (callerIsSub) {
    if (caller.name !== target.name) {
      return {
        ok: false,
        error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN,
        message: 'Sub-sessions may only pin or unpin themselves',
      };
    }
  } else {
    // Non-self mutations require the project's Brain explicitly; non-Brain project
    // workers (e.g. `deck_<project>_w1` without `parentSession`) are rejected.
    if (caller.role !== 'brain') {
      return {
        ok: false,
        error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN,
        message: 'Only the project Brain may pin or unpin other sub-sessions',
      };
    }
    const sessions = (deps.listSessions ?? listSessions)();
    if (resolveEffectiveProjectName(caller, sessions) !== resolveEffectiveProjectName(target, sessions)) {
      return {
        ok: false,
        error: SESSION_PIN_ERROR.SCOPE_FORBIDDEN,
        message: 'Brain may only pin or unpin sub-sessions in its own project',
      };
    }
  }

  const prevPinned = isSubSessionPinned(target);
  const nextPinned = normalized.value.pinned;
  const changed = prevPinned !== nextPinned;
  const updatedAt = (deps.now ?? Date.now)();
  const existingPending = pendingPinSyncs.get(target.name);
  let syncPending = Boolean(existingPending);

  if (changed) {
    const nextTransportConfig = patchTransportConfigPinned(target.transportConfig, nextPinned);
    const nextRecord: SessionRecord = {
      ...target,
      ...(nextTransportConfig !== undefined ? { transportConfig: nextTransportConfig } : {}),
      updatedAt,
    };
    if (nextTransportConfig === undefined) {
      delete nextRecord.transportConfig;
    }
    (deps.upsertSession ?? upsertSession)(nextRecord);
    try {
      (deps.persistSession ?? ((rec, name) => persistSessionRecord(rec, name)))(nextRecord, nextRecord.name);
    } catch (err) {
      logger.warn({ err, sessionName: nextRecord.name }, 'session_pin: failed to persist session record');
      return {
        ok: false,
        error: SESSION_PIN_ERROR.INTERNAL_ERROR,
        message: 'Failed to persist session pin state',
      };
    }
  }

  if (changed || existingPending) {
    const entry: PendingPinSync = {
      id: subIdOf(target.name),
      sessionName: target.name,
      ...(target.sessionInstanceId ? { instanceId: target.sessionInstanceId } : {}),
      opId: `pin_${randomUUID()}`,
      pinned: nextPinned,
      updatedAt,
      seq: ++pendingPinSeq,
    };
    rememberPendingPinSync(entry);
    syncPending = true;
    const link = deps.serverLink !== undefined ? deps.serverLink : getActiveServerLink();
    if (link) {
      deliverPinSync(link, entry);
    }
  }

  const activeOpenPairs = (deps.getActivePairs ?? defaultGetActivePairs)(target.name);
  return {
    ok: true,
    target: target.name,
    pinned: nextPinned,
    changed,
    ...(syncPending ? { syncPending: true } : {}),
    ...(activeOpenPairs.length > 0 ? { activeOpenPairs } : {}),
  };
}
