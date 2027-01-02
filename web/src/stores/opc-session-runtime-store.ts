/**
 * Fine-grained external store providing reactive per-(serverId, sessionName)
 * live runtime snapshots for OPC dispatch status badges without adding root
 * `App()` useState churn or polling.
 *
 * Strict invariants:
 * - A host being online alone NEVER proves a missing session has started.
 * - Main-session and sub-session snapshot validity are tracked separately so
 *   a main `session_list` never masks missing sub-session state (or vice versa).
 * - Host offline or `daemon.disconnected` ALWAYS clears cached sessions,
 *   removes main/sub validity, bumps epoch, and forces `sessionBusy: false`.
 * - Reconnecting (`daemon.reconnected` / `daemon.online` / `connected` /
 *   `offline -> online`) ALWAYS clears pre-reconnect state and bumps epoch so
 *   stale cached badges are NEVER reused before fresh authoritative data lands.
 * - Dropping the last remote watcher (`invalidateOpcRemoteServerSnapshot`)
 *   clears the remote slice and bumps epoch so remounting always re-reconciles.
 * - Within the same connection epoch, in-flight HTTP main/sub snapshots merge
 *   per-entity WS mutations (sets and cold-cache deletes) recorded while the
 *   request was in flight, so unrelated events never drop the snapshot and a
 *   deleted target never resurrects.
 * - Every session and sub-session is keyed by `${serverId}\0${sessionName}` so
 *   identically named sessions on different servers never collide.
 */
import { useEffect, useState } from 'preact/hooks';
import { MSG_DAEMON_OFFLINE, MSG_DAEMON_ONLINE } from '@shared/ack-protocol.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import type { OrgDispatchLiveRuntime } from '@shared/org-dispatches.js';
import { SUBSESSION_CREATED_BATCH_MSG } from '@shared/scale-limits.js';
import { isSubSessionName } from '../session-list-merge.js';
import type { ServerMessage } from '../ws-client.js';
import { registerAuthScopedCleanup } from './auth-scope.js';

export interface OpcRuntimeSessionEntry {
  name: string;
  state: string;
}

export interface OpcRuntimeSubSessionEntry {
  serverId?: string | null;
  sessionName: string;
  state: string;
}

export interface OpcRuntimeSubSessionSnapshotEntry {
  sessionName: string;
  state?: string | null;
}

export interface OpcRuntimeSnapshotInput {
  activeServerId?: string | null;
  servers: ReadonlyArray<{ id: string; status: string }>;
  sessions: readonly OpcRuntimeSessionEntry[];
  subSessions: readonly OpcRuntimeSubSessionEntry[];
}

type EntityMutation = { kind: 'set'; state: string } | { kind: 'delete' };

export interface OpcSnapshotToken {
  readonly kind: 'main' | 'sub';
  readonly serverId: string;
  readonly epoch: number;
  readonly seq: number;
  overlay: Map<string, EntityMutation>;
  supersededByFullList: boolean;
}

function makeKey(serverId: string, sessionName: string): string {
  return `${serverId}\0${sessionName}`;
}

function isStateOnline(state: string): boolean {
  return state !== 'stopped' && state !== 'unknown';
}

function isStateBusy(state: string): boolean {
  return state === 'running' || state === 'queued' || state === 'starting';
}

function runtimeEqual(
  a: OrgDispatchLiveRuntime | undefined,
  b: OrgDispatchLiveRuntime | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.sessionOnline === b.sessionOnline
    && a.sessionBusy === b.sessionBusy
    && a.hasPendingAskUser === b.hasPendingAskUser
    && a.pairActive === b.pairActive
    && a.targetUnstarted === b.targetUnstarted;
}

let serverOnlineById = new Map<string, boolean>();
let serverEpochById = new Map<string, number>();
let sessionStateByKey = new Map<string, string>();
let subSessionNameByIdByServer = new Map<string, Map<string, string>>();
let knownMainSessionLists = new Set<string>();
let knownSubSessionLists = new Set<string>();
let pendingMainSnapshots = new Map<string, Set<OpcSnapshotToken>>();
let pendingSubSnapshots = new Map<string, Set<OpcSnapshotToken>>();
let nextMainSnapshotSeqByServer = new Map<string, number>();
let nextSubSnapshotSeqByServer = new Map<string, number>();
let lastCommittedMainSeqByServer = new Map<string, number>();
let lastCommittedSubSeqByServer = new Map<string, number>();
let version = 0;
let cleanupRegistered = false;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

function bumpServerEpoch(serverId: string): number {
  const next = (serverEpochById.get(serverId) ?? 0) + 1;
  serverEpochById.set(serverId, next);
  return next;
}

function recordEntityMutation(
  registry: Map<string, Set<OpcSnapshotToken>>,
  serverId: string,
  entityName: string,
  mutation: EntityMutation,
): void {
  const tokens = registry.get(serverId);
  if (!tokens || tokens.size === 0 || !entityName) return;
  for (const token of tokens) {
    token.overlay.set(entityName, mutation);
  }
}

function markMainSnapshotsSuperseded(serverId: string): void {
  const tokens = pendingMainSnapshots.get(serverId);
  if (!tokens) return;
  for (const token of tokens) {
    token.supersededByFullList = true;
  }
}

function releaseSnapshotToken(
  registry: Map<string, Set<OpcSnapshotToken>>,
  token: OpcSnapshotToken,
): void {
  const tokens = registry.get(token.serverId);
  if (!tokens) return;
  tokens.delete(token);
  if (tokens.size === 0) registry.delete(token.serverId);
}

function clearServerSlice(
  sessions: Map<string, string>,
  knownMains: Set<string>,
  knownSubs: Set<string>,
  subNamesByServer: Map<string, Map<string, string>>,
  serverId: string,
): boolean {
  let changed = knownMains.delete(serverId);
  if (knownSubs.delete(serverId)) changed = true;
  if (subNamesByServer.delete(serverId)) changed = true;
  pendingMainSnapshots.delete(serverId);
  pendingSubSnapshots.delete(serverId);
  lastCommittedMainSeqByServer.delete(serverId);
  lastCommittedSubSeqByServer.delete(serverId);
  const prefix = `${serverId}\0`;
  for (const key of [...sessions.keys()]) {
    if (key.startsWith(prefix)) {
      sessions.delete(key);
      changed = true;
    }
  }
  return changed;
}

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    serverOnlineById = new Map();
    serverEpochById = new Map();
    sessionStateByKey = new Map();
    subSessionNameByIdByServer = new Map();
    knownMainSessionLists = new Set();
    knownSubSessionLists = new Set();
    pendingMainSnapshots = new Map();
    pendingSubSnapshots = new Map();
    nextMainSnapshotSeqByServer = new Map();
    nextSubSnapshotSeqByServer = new Map();
    lastCommittedMainSeqByServer = new Map();
    lastCommittedSubSeqByServer = new Map();
    emit();
  });
}

function rememberSubSessionName(serverId: string, id: string, sessionName: string): void {
  if (!id || !sessionName) return;
  let map = subSessionNameByIdByServer.get(serverId);
  if (!map) {
    map = new Map();
    subSessionNameByIdByServer.set(serverId, map);
  }
  map.set(id, sessionName);
}

function resolveSubSessionName(
  serverId: string,
  id: string,
  explicitName?: string,
): string {
  const trimmed = explicitName?.trim() || '';
  if (trimmed) {
    if (id) rememberSubSessionName(serverId, id, trimmed);
    return trimmed;
  }
  if (!id) return '';
  return subSessionNameByIdByServer.get(serverId)?.get(id) ?? (id.startsWith('deck_sub_') ? id : `deck_sub_${id}`);
}

function applyMainSessionsReplace(
  serverId: string,
  sessions: readonly OpcRuntimeSessionEntry[],
  overlay?: Map<string, EntityMutation>,
): boolean {
  const prefix = `${serverId}\0`;
  const nextSessions = new Map(sessionStateByKey);
  const nextKnownMains = new Set(knownMainSessionLists);
  let changed = !nextKnownMains.has(serverId);

  for (const key of [...nextSessions.keys()]) {
    if (key.startsWith(prefix)) {
      const name = key.slice(prefix.length);
      if (!isSubSessionName(name)) {
        nextSessions.delete(key);
      }
    }
  }
  const merged = new Map<string, string>();
  for (const entry of sessions) {
    if (!entry.name || isSubSessionName(entry.name)) continue;
    merged.set(entry.name, entry.state);
  }
  if (overlay && overlay.size > 0) {
    for (const [name, mut] of overlay) {
      if (isSubSessionName(name)) continue;
      if (mut.kind === 'delete') merged.delete(name);
      else merged.set(name, mut.state);
    }
  }
  for (const [name, state] of merged) {
    nextSessions.set(makeKey(serverId, name), state);
  }
  nextKnownMains.add(serverId);

  if (!changed && nextSessions.size !== sessionStateByKey.size) changed = true;
  if (!changed) {
    for (const [k, v] of nextSessions) {
      if (sessionStateByKey.get(k) !== v) { changed = true; break; }
    }
  }
  if (!changed) {
    for (const [k] of sessionStateByKey) {
      if (!nextSessions.has(k)) { changed = true; break; }
    }
  }

  sessionStateByKey = nextSessions;
  knownMainSessionLists = nextKnownMains;
  return changed;
}

function applySubSessionsReplace(
  serverId: string,
  subSessions: readonly OpcRuntimeSubSessionSnapshotEntry[],
  overlay?: Map<string, EntityMutation>,
): boolean {
  const prefix = `${serverId}\0`;
  const nextSessions = new Map(sessionStateByKey);
  const nextKnownSubs = new Set(knownSubSessionLists);
  const allCarryLiveState = subSessions.every((s) => typeof s.state === 'string' && s.state.length > 0);
  let changed = allCarryLiveState && !nextKnownSubs.has(serverId);

  for (const key of [...nextSessions.keys()]) {
    if (key.startsWith(prefix)) {
      const name = key.slice(prefix.length);
      if (isSubSessionName(name)) {
        nextSessions.delete(key);
      }
    }
  }

  const merged = new Map<string, string>();
  for (const entry of subSessions) {
    const cleanName = entry.sessionName?.trim() || '';
    if (!cleanName || !isSubSessionName(cleanName)) continue;
    const rawId = cleanName.startsWith('deck_sub_') ? cleanName.slice('deck_sub_'.length) : cleanName;
    rememberSubSessionName(serverId, rawId, cleanName);
    if (typeof entry.state === 'string' && entry.state.length > 0) {
      merged.set(cleanName, entry.state);
    }
  }
  // Apply newer live WS mutations (sets and cold-cache deletes) recorded while
  // this HTTP snapshot was in flight so unrelated updates never discard the
  // snapshot and deleted targets never resurrect.
  if (overlay && overlay.size > 0) {
    for (const [name, mut] of overlay) {
      if (!isSubSessionName(name)) continue;
      if (mut.kind === 'delete') {
        merged.delete(name);
      } else {
        const rawId = name.startsWith('deck_sub_') ? name.slice('deck_sub_'.length) : name;
        rememberSubSessionName(serverId, rawId, name);
        merged.set(name, mut.state);
      }
    }
  }
  for (const [name, state] of merged) {
    nextSessions.set(makeKey(serverId, name), state);
  }
  if (allCarryLiveState) {
    nextKnownSubs.add(serverId);
  } else {
    if (nextKnownSubs.delete(serverId)) changed = true;
  }

  if (!changed && nextSessions.size !== sessionStateByKey.size) changed = true;
  if (!changed) {
    for (const [k, v] of nextSessions) {
      if (sessionStateByKey.get(k) !== v) { changed = true; break; }
    }
  }
  if (!changed) {
    for (const [k] of sessionStateByKey) {
      if (!nextSessions.has(k)) { changed = true; break; }
    }
  }

  sessionStateByKey = nextSessions;
  knownSubSessionLists = nextKnownSubs;
  return changed;
}

/**
 * Publish live server, main-session, and sub-session runtime states from `App()`.
 * Preserves live remote-server slices while clearing any server that goes offline,
 * transitions back online (awaiting fresh data), or leaves the account list.
 */
export function publishOpcSessionRuntimes(input: OpcRuntimeSnapshotInput): void {
  ensureCleanup();
  const nextServers = new Map<string, boolean>();
  for (const srv of input.servers) {
    if (!srv.id) continue;
    nextServers.set(srv.id, srv.status === 'online');
  }

  const nextKnownMains = new Set<string>(knownMainSessionLists);
  const nextKnownSubs = new Set<string>(knownSubSessionLists);
  const nextSessions = new Map<string, string>(sessionStateByKey);
  const nextSubNames = new Map<string, Map<string, string>>();
  for (const [sid, map] of subSessionNameByIdByServer) {
    nextSubNames.set(sid, new Map(map));
  }

  let epochBumped = false;
  for (const [sid, nextOnline] of nextServers) {
    const prevOnline = serverOnlineById.get(sid);
    if (!nextOnline) {
      if (prevOnline !== false) {
        bumpServerEpoch(sid);
        epochBumped = true;
      }
      clearServerSlice(nextSessions, nextKnownMains, nextKnownSubs, nextSubNames, sid);
    } else if (prevOnline === false) {
      bumpServerEpoch(sid);
      epochBumped = true;
      clearServerSlice(nextSessions, nextKnownMains, nextKnownSubs, nextSubNames, sid);
    }
  }

  if (nextServers.size > 0) {
    const knownServerIds = new Set<string>([
      ...nextKnownMains,
      ...nextKnownSubs,
      ...nextSubNames.keys(),
      ...[...nextSessions.keys()].map((k) => k.slice(0, k.indexOf('\0'))).filter(Boolean),
    ]);
    for (const sid of knownServerIds) {
      if (!nextServers.has(sid)) {
        bumpServerEpoch(sid);
        epochBumped = true;
        clearServerSlice(nextSessions, nextKnownMains, nextKnownSubs, nextSubNames, sid);
      }
    }
  }

  const activeSid = input.activeServerId?.trim() || '';
  if (activeSid && nextServers.get(activeSid) !== false) {
    const prefix = `${activeSid}\0`;
    for (const key of [...nextSessions.keys()]) {
      if (key.startsWith(prefix)) {
        nextSessions.delete(key);
      }
    }
    nextKnownMains.add(activeSid);
    nextKnownSubs.add(activeSid);
    for (const s of input.sessions) {
      if (!s.name) continue;
      nextSessions.set(makeKey(activeSid, s.name), s.state);
    }
  }

  for (const sub of input.subSessions) {
    const sid = sub.serverId?.trim() || activeSid;
    if (!sid || !sub.sessionName) continue;
    if (nextServers.get(sid) === false) continue;
    nextSessions.set(makeKey(sid, sub.sessionName), sub.state);
  }

  let changed = epochBumped
    || nextServers.size !== serverOnlineById.size
    || nextSessions.size !== sessionStateByKey.size
    || nextKnownMains.size !== knownMainSessionLists.size
    || nextKnownSubs.size !== knownSubSessionLists.size;

  if (!changed) {
    for (const [id, online] of nextServers) {
      if (serverOnlineById.get(id) !== online) { changed = true; break; }
    }
  }
  if (!changed) {
    for (const [key, state] of nextSessions) {
      if (sessionStateByKey.get(key) !== state) { changed = true; break; }
    }
  }
  if (!changed) {
    for (const sid of nextKnownMains) {
      if (!knownMainSessionLists.has(sid)) { changed = true; break; }
    }
  }
  if (!changed) {
    for (const sid of nextKnownSubs) {
      if (!knownSubSessionLists.has(sid)) { changed = true; break; }
    }
  }

  if (!changed) return;
  serverOnlineById = nextServers;
  sessionStateByKey = nextSessions;
  knownMainSessionLists = nextKnownMains;
  knownSubSessionLists = nextKnownSubs;
  subSessionNameByIdByServer = nextSubNames;
  emit();
}

export function getOpcServerRuntimeEpoch(serverId: string | null | undefined): number {
  const sid = serverId?.trim() || '';
  return sid ? (serverEpochById.get(sid) ?? 0) : 0;
}

export function isOpcServerRuntimeOnline(serverId: string | null | undefined): boolean | undefined {
  const sid = serverId?.trim() || '';
  return sid ? serverOnlineById.get(sid) : undefined;
}

export function isOpcServerRuntimeListKnown(serverId: string | null | undefined): boolean {
  const sid = serverId?.trim() || '';
  return sid ? knownMainSessionLists.has(sid) : false;
}

export function isOpcServerRuntimeSubListKnown(serverId: string | null | undefined): boolean {
  const sid = serverId?.trim() || '';
  return sid ? knownSubSessionLists.has(sid) : false;
}

/**
 * Begin tracking per-session WS mutations occurring while an HTTP main-session
 * snapshot fetch is in flight for `serverId`.
 */
export function beginOpcRemoteMainSnapshot(serverId: string): OpcSnapshotToken {
  ensureCleanup();
  const sid = serverId.trim();
  const seq = (nextMainSnapshotSeqByServer.get(sid) ?? 0) + 1;
  nextMainSnapshotSeqByServer.set(sid, seq);
  const token: OpcSnapshotToken = {
    kind: 'main',
    serverId: sid,
    epoch: getOpcServerRuntimeEpoch(sid),
    seq,
    overlay: new Map(),
    supersededByFullList: false,
  };
  let set = pendingMainSnapshots.get(sid);
  if (!set) {
    set = new Set();
    pendingMainSnapshots.set(sid, set);
  }
  set.add(token);
  return token;
}

/**
 * Begin tracking per-sub-session WS mutations (including cold-cache deletes)
 * occurring while an HTTP sub-session snapshot fetch is in flight for `serverId`.
 */
export function beginOpcRemoteSubSnapshot(serverId: string): OpcSnapshotToken {
  ensureCleanup();
  const sid = serverId.trim();
  const seq = (nextSubSnapshotSeqByServer.get(sid) ?? 0) + 1;
  nextSubSnapshotSeqByServer.set(sid, seq);
  const token: OpcSnapshotToken = {
    kind: 'sub',
    serverId: sid,
    epoch: getOpcServerRuntimeEpoch(sid),
    seq,
    overlay: new Map(),
    supersededByFullList: false,
  };
  let set = pendingSubSnapshots.get(sid);
  if (!set) {
    set = new Set();
    pendingSubSnapshots.set(sid, set);
  }
  set.add(token);
  return token;
}

export function abortOpcRemoteSnapshot(token: OpcSnapshotToken): void {
  releaseSnapshotToken(token.kind === 'main' ? pendingMainSnapshots : pendingSubSnapshots, token);
}

/**
 * Commit an in-flight HTTP main-session snapshot, applying any same-epoch WS
 * mutations recorded after `beginOpcRemoteMainSnapshot`. Drops the snapshot if
 * the server is offline, the epoch changed, a full WS `session_list` arrived,
 * or a newer HTTP snapshot for the same server already committed.
 */
export function commitOpcRemoteMainSessionSnapshot(
  token: OpcSnapshotToken,
  sessions: readonly OpcRuntimeSessionEntry[],
): boolean {
  releaseSnapshotToken(pendingMainSnapshots, token);
  const sid = token.serverId;
  if (!sid || token.supersededByFullList) return false;
  if (serverOnlineById.get(sid) === false) return false;
  if ((serverEpochById.get(sid) ?? 0) !== token.epoch) return false;
  if (token.seq <= (lastCommittedMainSeqByServer.get(sid) ?? 0)) return false;
  lastCommittedMainSeqByServer.set(sid, token.seq);
  const changed = applyMainSessionsReplace(sid, sessions, token.overlay);
  if (changed) emit();
  return changed;
}

/**
 * Commit an in-flight HTTP sub-session snapshot, merging every per-sub-session
 * WS mutation (updates and cold-cache deletes) recorded after
 * `beginOpcRemoteSubSnapshot`. Drops the snapshot when offline, epoch changed,
 * or a newer HTTP snapshot already committed (even if the newer snapshot was
 * identical to the prior empty list).
 */
export function commitOpcRemoteSubSessionSnapshot(
  token: OpcSnapshotToken,
  subSessions: readonly OpcRuntimeSubSessionSnapshotEntry[],
): boolean {
  releaseSnapshotToken(pendingSubSnapshots, token);
  const sid = token.serverId;
  if (!sid) return false;
  if (serverOnlineById.get(sid) === false) return false;
  if ((serverEpochById.get(sid) ?? 0) !== token.epoch) return false;
  if (token.seq <= (lastCommittedSubSeqByServer.get(sid) ?? 0)) return false;
  lastCommittedSubSeqByServer.set(sid, token.seq);
  const changed = applySubSessionsReplace(sid, subSessions, token.overlay);
  if (changed) emit();
  return changed;
}

/**
 * Invalidate a remote server's cached main & sub slices and bump its epoch
 * without changing whether the host is considered online (used when the last
 * watcher unmounts so remounting always re-reconciles from live data).
 */
export function invalidateOpcRemoteServerSnapshot(serverId: string): void {
  const sid = serverId.trim();
  if (!sid) return;
  ensureCleanup();
  const nextSessions = new Map(sessionStateByKey);
  const nextKnownMains = new Set(knownMainSessionLists);
  const nextKnownSubs = new Set(knownSubSessionLists);
  const nextSubNames = new Map(subSessionNameByIdByServer);
  const cleared = clearServerSlice(nextSessions, nextKnownMains, nextKnownSubs, nextSubNames, sid);
  bumpServerEpoch(sid);
  sessionStateByKey = nextSessions;
  knownMainSessionLists = nextKnownMains;
  knownSubSessionLists = nextKnownSubs;
  subSessionNameByIdByServer = nextSubNames;
  if (cleared) emit();
}

/**
 * Mark a server offline/disconnected, discarding its stale sessions and bumping
 * its epoch so any late in-flight fetch or buffered frame is rejected.
 */
export function markOpcServerOffline(serverId: string): void {
  const sid = serverId.trim();
  if (!sid) return;
  ensureCleanup();
  const prevOnline = serverOnlineById.get(sid);
  const nextSessions = new Map(sessionStateByKey);
  const nextKnownMains = new Set(knownMainSessionLists);
  const nextKnownSubs = new Set(knownSubSessionLists);
  const nextSubNames = new Map(subSessionNameByIdByServer);
  const cleared = clearServerSlice(nextSessions, nextKnownMains, nextKnownSubs, nextSubNames, sid);
  const nextServers = new Map(serverOnlineById);
  nextServers.set(sid, false);
  bumpServerEpoch(sid);
  serverOnlineById = nextServers;
  sessionStateByKey = nextSessions;
  knownMainSessionLists = nextKnownMains;
  knownSubSessionLists = nextKnownSubs;
  subSessionNameByIdByServer = nextSubNames;
  if (prevOnline !== false || cleared) {
    emit();
  }
}

/**
 * Mark a server online/reconnected. Always clears any pre-reconnect cached
 * slice and bumps epoch (even when `prevOnline === true`, covering grace-period
 * `daemon.disconnected` -> `daemon.reconnected` transitions) so fresh main and
 * sub snapshots are always requested.
 */
export function markOpcServerReconnected(serverId: string): void {
  const sid = serverId.trim();
  if (!sid) return;
  ensureCleanup();
  const nextServers = new Map(serverOnlineById);
  nextServers.set(sid, true);
  const nextSessions = new Map(sessionStateByKey);
  const nextKnownMains = new Set(knownMainSessionLists);
  const nextKnownSubs = new Set(knownSubSessionLists);
  const nextSubNames = new Map(subSessionNameByIdByServer);
  clearServerSlice(nextSessions, nextKnownMains, nextKnownSubs, nextSubNames, sid);
  bumpServerEpoch(sid);
  serverOnlineById = nextServers;
  sessionStateByKey = nextSessions;
  knownMainSessionLists = nextKnownMains;
  knownSubSessionLists = nextKnownSubs;
  subSessionNameByIdByServer = nextSubNames;
  emit();
}

/**
 * Convenience helper for direct main-session snapshot commits (guards epoch & online).
 */
export function applyOpcRemoteMainSessionSnapshot(
  serverId: string,
  expectedEpoch: number,
  sessions: readonly OpcRuntimeSessionEntry[],
): boolean {
  const sid = serverId.trim();
  if (!sid) return false;
  ensureCleanup();
  if (serverOnlineById.get(sid) === false) return false;
  if ((serverEpochById.get(sid) ?? 0) !== expectedEpoch) return false;
  const changed = applyMainSessionsReplace(sid, sessions);
  if (changed) emit();
  return changed;
}

/**
 * Convenience helper for direct sub-session snapshot commits (guards epoch & online).
 */
export function applyOpcRemoteSubSessionSnapshot(
  serverId: string,
  expectedEpoch: number,
  subSessions: readonly OpcRuntimeSubSessionSnapshotEntry[],
): boolean {
  const sid = serverId.trim();
  if (!sid) return false;
  ensureCleanup();
  if (serverOnlineById.get(sid) === false) return false;
  if ((serverEpochById.get(sid) ?? 0) !== expectedEpoch) return false;
  const changed = applySubSessionsReplace(sid, subSessions);
  if (changed) emit();
  return changed;
}

/**
 * Apply a live WS message from a watched remote server to its isolated slice.
 * Always records per-entity mutations (including cold-cache deletes) into any
 * same-epoch in-flight snapshot tokens so concurrent HTTP snapshots merge cleanly.
 */
export function applyOpcRemoteServerMessage(
  serverId: string,
  msg: ServerMessage,
): { needsRefresh: boolean } {
  const sid = serverId.trim();
  if (!sid) return { needsRefresh: false };
  ensureCleanup();

  if (msg.type === MSG_DAEMON_OFFLINE || msg.type === DAEMON_MSG.DISCONNECTED) {
    markOpcServerOffline(sid);
    return { needsRefresh: false };
  }
  if (msg.type === MSG_DAEMON_ONLINE || msg.type === DAEMON_MSG.RECONNECTED) {
    markOpcServerReconnected(sid);
    return { needsRefresh: true };
  }
  if (msg.type === 'session.event') {
    if (msg.event === 'disconnected') {
      markOpcServerOffline(sid);
      return { needsRefresh: false };
    }
    if (msg.event === 'connected') {
      markOpcServerReconnected(sid);
      return { needsRefresh: true };
    }
    if (serverOnlineById.get(sid) === false) return { needsRefresh: false };
    if (msg.session && !isSubSessionName(msg.session)) {
      const key = makeKey(sid, msg.session);
      const nextSessions = new Map(sessionStateByKey);
      let changed = false;
      if (msg.event === 'stopped') {
        recordEntityMutation(pendingMainSnapshots, sid, msg.session, { kind: 'delete' });
        changed = nextSessions.delete(key);
      } else if (typeof msg.state === 'string') {
        recordEntityMutation(pendingMainSnapshots, sid, msg.session, { kind: 'set', state: msg.state });
        if (nextSessions.get(key) !== msg.state) {
          nextSessions.set(key, msg.state);
          changed = true;
        }
      }
      if (changed) {
        sessionStateByKey = nextSessions;
        emit();
      }
    }
    return { needsRefresh: false };
  }

  if (serverOnlineById.get(sid) === false) return { needsRefresh: false };

  if (msg.type === 'session_list') {
    markMainSnapshotsSuperseded(sid);
    const changed = applyMainSessionsReplace(
      sid,
      msg.sessions.map((s) => ({ name: s.name, state: s.state })),
    );
    if (changed) emit();
    return { needsRefresh: false };
  }

  if (msg.type === 'subsession.created' || msg.type === SUBSESSION_CREATED_BATCH_MSG) {
    const rawItems = msg.type === SUBSESSION_CREATED_BATCH_MSG ? msg.items : [msg];
    const nextSessions = new Map(sessionStateByKey);
    let changed = false;
    for (const item of rawItems) {
      const id = typeof item.id === 'string' ? item.id : '';
      const name = resolveSubSessionName(sid, id, item.sessionName);
      if (!name) continue;
      const state = typeof item.state === 'string' ? item.state : 'idle';
      recordEntityMutation(pendingSubSnapshots, sid, name, { kind: 'set', state });
      const key = makeKey(sid, name);
      if (nextSessions.get(key) !== state) {
        nextSessions.set(key, state);
        changed = true;
      }
    }
    if (changed) {
      sessionStateByKey = nextSessions;
      emit();
    }
    return { needsRefresh: false };
  }

  if (msg.type === 'subsession.sync') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const name = resolveSubSessionName(sid, id, msg.sessionName);
    if (!name || typeof msg.state !== 'string') return { needsRefresh: false };
    recordEntityMutation(pendingSubSnapshots, sid, name, { kind: 'set', state: msg.state });
    const key = makeKey(sid, name);
    if (sessionStateByKey.get(key) !== msg.state) {
      const nextSessions = new Map(sessionStateByKey);
      nextSessions.set(key, msg.state);
      sessionStateByKey = nextSessions;
      emit();
    }
    return { needsRefresh: false };
  }

  if (msg.type === 'subsession.removed') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const name = resolveSubSessionName(sid, id, msg.sessionName);
    if (!name) return { needsRefresh: false };
    // Always record delete into in-flight snapshot overlays even on a cold cache
    // so an older HTTP response cannot resurrect the removed sub-session.
    recordEntityMutation(pendingSubSnapshots, sid, name, { kind: 'delete' });
    const subMap = subSessionNameByIdByServer.get(sid);
    if (id && subMap) subMap.delete(id);
    const key = makeKey(sid, name);
    if (sessionStateByKey.delete(key)) {
      emit();
    }
    return { needsRefresh: false };
  }

  return { needsRefresh: false };
}

/**
 * Pure runtime derivation for a single `(serverId, sessionName)` target.
 * - Offline server always forces `sessionOnline: false, sessionBusy: false`.
 * - Missing session on an authoritative list (checked separately for main vs
 *   sub sessions) is treated as unstarted, never inferred online from the host.
 */
export function resolveOpcSessionLiveRuntime(
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): OrgDispatchLiveRuntime {
  const cleanSession = sessionName?.trim() || '';
  if (!cleanSession) {
    return { sessionOnline: false, sessionBusy: false, targetUnstarted: true };
  }
  const cleanServerId = serverId?.trim() || '';
  if (!cleanServerId) {
    return { sessionOnline: false, sessionBusy: false };
  }
  const serverOnline = serverOnlineById.get(cleanServerId);
  if (serverOnline === false) {
    return { sessionOnline: false, sessionBusy: false };
  }
  const state = sessionStateByKey.get(makeKey(cleanServerId, cleanSession));
  if (state === undefined) {
    const listKnown = isSubSessionName(cleanSession)
      ? knownSubSessionLists.has(cleanServerId)
      : knownMainSessionLists.has(cleanServerId);
    return listKnown
      ? { sessionOnline: false, sessionBusy: false, targetUnstarted: true }
      : { sessionOnline: false, sessionBusy: false };
  }
  const online = isStateOnline(state);
  return {
    sessionOnline: online,
    sessionBusy: online && isStateBusy(state),
  };
}

/**
 * Subscribe to runtime version changes outside React (used by remote watcher).
 */
export function subscribeOpcSessionRuntimes(listener: () => void): () => void {
  ensureCleanup();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Leaf React/Preact hook subscribing to reactive runtime updates.
 * Re-renders the caller only when the resolved runtime snapshot changes.
 */
export function useOpcSessionRuntimeVersion(): number {
  const [rev, setRev] = useState(version);
  useEffect(() => {
    ensureCleanup();
    setRev(version);
    const onChange = () => setRev(version);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);
  return rev;
}

export function areOpcLiveRuntimesEqual(
  a: OrgDispatchLiveRuntime | undefined,
  b: OrgDispatchLiveRuntime | undefined,
): boolean {
  return runtimeEqual(a, b);
}

export function __resetOpcSessionRuntimeStoreForTests(): void {
  serverOnlineById = new Map();
  serverEpochById = new Map();
  sessionStateByKey = new Map();
  subSessionNameByIdByServer = new Map();
  knownMainSessionLists = new Set();
  knownSubSessionLists = new Set();
  pendingMainSnapshots = new Map();
  pendingSubSnapshots = new Map();
  nextMainSnapshotSeqByServer = new Map();
  nextSubSnapshotSeqByServer = new Map();
  lastCommittedMainSeqByServer = new Map();
  lastCommittedSubSeqByServer = new Map();
  version = 0;
  listeners.clear();
}
