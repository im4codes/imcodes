/**
 * Bounded LRU keep-alive pool for cross-server Workspace Aggregate WebSocket
 * connections and hot server snapshots.
 *
 * Parked sockets stay connected in the background so switching between servers
 * in the aggregate workbench reuses live connections and restores hot session
 * snapshots in a single frame without a new ws-ticket, TLS/WS handshake, or
 * connecting/offline flash. Background listeners update ONLY in-memory pool
 * snapshots and never call `App()` `setState` (preserving WKWebView render
 * isolation).
 */
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { MSG_DAEMON_ONLINE, MSG_DAEMON_OFFLINE } from '@shared/ack-protocol.js';
import { isNavigableMainSession, isSubSessionName, mergeSessionListEntry, parseMainSessionName, type IncomingSessionListEntry } from './session-list-merge.js';
import { shareTargetKey, type ShareTarget } from './tab-sharing-ui.js';
import type { ServerMessage } from './ws-client.js';
import type { SessionInfo } from './types.js';
import type { SubSession } from './hooks/useSubSessions.js';

export const AGGREGATE_WS_POOL_MAX_DESKTOP = 6;
export const AGGREGATE_WS_POOL_MAX_MOBILE = 4;
export const AGGREGATE_PANE_RESIDENT_MAX_DESKTOP = 8;
export const AGGREGATE_PANE_RESIDENT_MAX_MOBILE = 4;

/** Minimal structural contract satisfied by `WsClient` (also enables clean unit testing). */
export interface AggregatePooledWsLike {
  readonly connected: boolean;
  readonly connecting?: boolean;
  connect(): void;
  disconnect(): void;
  onMessage(handler: (msg: ServerMessage) => void): () => void;
  onLatency(fn: ((ms: number) => void) | null): void;
  requestSessionList?(): void;
  notifyBackgrounded?(): void;
  notifyForegrounded?(): void;
  resumeConnection?(force?: boolean): void;
  targetsServer?(serverId: string): boolean;
}

export interface AggregateAuthoritativeCatalog {
  readonly serverId: string;
  readonly complete: boolean;
  readonly confirmedMainNames: ReadonlySet<string> | null;
}

export interface AggregateServerSnapshot {
  serverId: string;
  accountScopeKey: string;
  shareTargetKey: string;
  connected: boolean;
  /** `null` = unknown (not yet observed), `true` = online, `false` = explicitly offline. */
  daemonOnline: boolean | null;
  sessions: SessionInfo[];
  sessionsLoaded: boolean;
  subSessions: readonly SubSession[];
  subSessionsLoaded: boolean;
  authoritativeMainCatalog: AggregateAuthoritativeCatalog | null;
  wsAuthoritativeEpoch: { serverId: string; epoch: number } | null;
  lastLatencyMs: number | null;
  updatedAt: number;
}

export interface AggregateWsPoolEntry<T extends AggregatePooledWsLike = AggregatePooledWsLike> {
  readonly key: string;
  readonly serverId: string;
  readonly accountScopeKey: string;
  readonly shareTargetKey: string;
  readonly ws: T;
  active: boolean;
  lastUsedAt: number;
  snapshot: AggregateServerSnapshot;
  parkedUnsub: (() => void) | null;
}

export interface AggregateResidentTabRef {
  readonly serverId: string;
  readonly sessionName: string;
  readonly key: string;
}

export function buildAggregateWsAccountScope(
  baseUrl?: string | null,
  authUserId?: string | null,
  accountUserId?: string | null,
): string {
  const b = typeof baseUrl === 'string' ? baseUrl.trim().toLowerCase() : '';
  const authU = typeof authUserId === 'string' ? authUserId.trim() : '';
  const scopedU = typeof accountUserId === 'string' ? accountUserId.trim() : '';
  return `${b}#${authU}#${scopedU}`;
}

export function buildAggregateWsPoolKey(
  accountScopeKey: string,
  serverId: string,
  shareTarget?: ShareTarget | null,
): string {
  const targetToken = shareTarget ? `share:${shareTargetKey(shareTarget)}` : 'owned';
  return `${accountScopeKey}\0${serverId}\0${targetToken}`;
}

export function buildPaneSessionKey(serverId: string | null | undefined, sessionName: string): string {
  return `${serverId ?? ''}\0${sessionName}`;
}

export function getAggregateWsPoolMax(isMobileRuntime: boolean): number {
  return isMobileRuntime ? AGGREGATE_WS_POOL_MAX_MOBILE : AGGREGATE_WS_POOL_MAX_DESKTOP;
}

export function getAggregatePaneResidentMax(isMobileRuntime: boolean): number {
  return isMobileRuntime ? AGGREGATE_PANE_RESIDENT_MAX_MOBILE : AGGREGATE_PANE_RESIDENT_MAX_DESKTOP;
}

function createEmptySnapshot(
  serverId: string,
  accountScopeKey: string,
  targetToken: string,
  connected: boolean,
): AggregateServerSnapshot {
  return {
    serverId,
    accountScopeKey,
    shareTargetKey: targetToken,
    connected,
    daemonOnline: null,
    sessions: [],
    sessionsLoaded: false,
    subSessions: [],
    subSessionsLoaded: false,
    authoritativeMainCatalog: null,
    wsAuthoritativeEpoch: null,
    lastLatencyMs: null,
    updatedAt: 0,
  };
}

function applyBackgroundMessageToSnapshot<T extends AggregatePooledWsLike>(
  entry: AggregateWsPoolEntry<T>,
  msg: ServerMessage,
  onUnauthorized: () => void,
): void {
  const snap = entry.snapshot;
  if (msg.type === 'session.event') {
    if (msg.event === 'connect_error' && (msg.reason === 'ws_auth_401' || msg.reason === 'ws_auth_403')) {
      onUnauthorized();
      return;
    }
    if (msg.event === 'connected') {
      snap.connected = true;
      snap.updatedAt = Date.now();
      if (!snap.sessionsLoaded) {
        try { entry.ws.requestSessionList?.(); } catch { /* best-effort */ }
      }
      return;
    }
    if (msg.event === 'disconnected') {
      snap.connected = false;
      snap.daemonOnline = false;
      snap.updatedAt = Date.now();
      return;
    }
    if (msg.session && !isSubSessionName(msg.session)) {
      const eventState = msg.state;
      const shouldRemove = msg.event === 'stopped' && !snap.sessions.find((s) => s.name === msg.session)?.incognito;
      if (shouldRemove) {
        snap.sessions = snap.sessions.filter((s) => s.name !== msg.session);
      } else {
        const idx = snap.sessions.findIndex((s) => s.name === msg.session);
        if (idx >= 0) {
          snap.sessions = snap.sessions.map((s, i) => (
            i === idx ? { ...s, state: eventState as SessionInfo['state'] } : s
          ));
        } else {
          const parsed = parseMainSessionName(msg.session);
          snap.sessions = [
            ...snap.sessions,
            {
              name: msg.session,
              project: parsed?.project ?? msg.session,
              role: parsed?.role ?? 'brain',
              agentType: 'unknown',
              state: eventState as SessionInfo['state'],
            },
          ];
        }
      }
      snap.updatedAt = Date.now();
    }
    return;
  }

  if (msg.type === 'session_list') {
    const msgEnvDisabled = (msg as { taskPairEngineEnvDisabled?: boolean }).taskPairEngineEnvDisabled === true;
    const prevByName = new Map(snap.sessions.map((s) => [s.name, s]));
    const nextSessions: SessionInfo[] = [];
    for (const raw of msg.sessions) {
      if (isSubSessionName(raw.name)) continue;
      const entryRaw = raw as IncomingSessionListEntry;
      const incoming: IncomingSessionListEntry = {
        ...entryRaw,
        taskPairEngineEnvDisabled: entryRaw.taskPairEngineEnvDisabled !== undefined
          ? entryRaw.taskPairEngineEnvDisabled === true
          : msgEnvDisabled,
      };
      nextSessions.push(mergeSessionListEntry(incoming, prevByName.get(incoming.name)));
    }
    // Preserve incognito main sessions across background refreshes
    const nextNames = new Set(nextSessions.map((s) => s.name));
    for (const prev of snap.sessions) {
      if (prev.incognito === true && !nextNames.has(prev.name)) {
        nextSessions.push(prev);
      }
    }
    snap.sessions = nextSessions;
    snap.sessionsLoaded = true;
    snap.daemonOnline = true;
    snap.authoritativeMainCatalog = {
      serverId: entry.serverId,
      complete: true,
      confirmedMainNames: null,
    };
    snap.updatedAt = Date.now();
    return;
  }

  if (msg.type === MSG_DAEMON_ONLINE || msg.type === DAEMON_MSG.RECONNECTED) {
    snap.daemonOnline = true;
    snap.updatedAt = Date.now();
    if (msg.type === DAEMON_MSG.RECONNECTED) {
      try { entry.ws.requestSessionList?.(); } catch { /* best-effort */ }
    }
    return;
  }

  if (msg.type === MSG_DAEMON_OFFLINE) {
    snap.daemonOnline = false;
    snap.sessionsLoaded = true;
    snap.updatedAt = Date.now();
  }
}

export class AggregateWsPool<T extends AggregatePooledWsLike = AggregatePooledWsLike> {
  // Ordered LRU map: oldest at front, most recently used at back.
  private readonly entries = new Map<string, AggregateWsPoolEntry<T>>();
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  getKeys(): string[] {
    return Array.from(this.entries.keys());
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): AggregateWsPoolEntry<T> | undefined {
    return this.entries.get(key);
  }

  getSnapshot(key: string): AggregateServerSnapshot | null {
    return this.entries.get(key)?.snapshot ?? null;
  }

  getByServerId(
    accountScopeKey: string,
    serverId: string,
    shareTarget?: ShareTarget | null,
  ): AggregateWsPoolEntry<T> | undefined {
    const key = buildAggregateWsPoolKey(accountScopeKey, serverId, shareTarget);
    return this.entries.get(key);
  }

  private detachParkedListeners(entry: AggregateWsPoolEntry<T>): void {
    if (entry.parkedUnsub) {
      try { entry.parkedUnsub(); } catch { /* ignore */ }
      entry.parkedUnsub = null;
    }
    try { entry.ws.onLatency(null); } catch { /* ignore */ }
  }

  private attachParkedListeners(entry: AggregateWsPoolEntry<T>): void {
    this.detachParkedListeners(entry);
    entry.parkedUnsub = entry.ws.onMessage((msg) => {
      applyBackgroundMessageToSnapshot(entry, msg, () => {
        this.evict(entry.key);
      });
    });
    entry.ws.onLatency((ms) => {
      entry.snapshot.lastLatencyMs = ms;
    });
  }

  private touchMru(entry: AggregateWsPoolEntry<T>): void {
    entry.lastUsedAt = this.now();
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
  }

  private evictToFit(maxEntries: number): void {
    if (this.entries.size <= maxEntries) return;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (this.entries.size <= maxEntries) break;
      if (entry.active) continue;
      this.evict(key);
    }
  }

  acquire(params: {
    key: string;
    serverId: string;
    accountScopeKey: string;
    shareTarget?: ShareTarget | null;
    maxEntries: number;
    create: () => T;
  }): { ws: T; entry: AggregateWsPoolEntry<T>; reused: boolean } {
    const existing = this.entries.get(params.key);
    if (existing) {
      this.detachParkedListeners(existing);
      existing.active = true;
      existing.snapshot.connected = existing.ws.connected;
      this.touchMru(existing);
      this.evictToFit(params.maxEntries);
      return { ws: existing.ws, entry: existing, reused: true };
    }

    this.evictToFit(Math.max(0, params.maxEntries - 1));
    const ws = params.create();
    const targetToken = params.shareTarget ? `share:${shareTargetKey(params.shareTarget)}` : 'owned';
    const entry: AggregateWsPoolEntry<T> = {
      key: params.key,
      serverId: params.serverId,
      accountScopeKey: params.accountScopeKey,
      shareTargetKey: targetToken,
      ws,
      active: true,
      lastUsedAt: this.now(),
      snapshot: createEmptySnapshot(params.serverId, params.accountScopeKey, targetToken, ws.connected),
      parkedUnsub: null,
    };
    this.entries.set(params.key, entry);
    return { ws, entry, reused: false };
  }

  /** Adopt an already-connected active socket (e.g. opened before entering Aggregate Workspace). */
  adoptActive(params: {
    key: string;
    serverId: string;
    accountScopeKey: string;
    shareTarget?: ShareTarget | null;
    ws: T;
    maxEntries: number;
    snapshotPatch?: Partial<Omit<AggregateServerSnapshot, 'serverId' | 'accountScopeKey' | 'shareTargetKey'>>;
  }): AggregateWsPoolEntry<T> {
    const existing = this.entries.get(params.key);
    if (existing && existing.ws === params.ws) {
      this.detachParkedListeners(existing);
      existing.active = true;
      if (params.snapshotPatch) {
        existing.snapshot = {
          ...existing.snapshot,
          ...params.snapshotPatch,
          connected: existing.ws.connected,
          updatedAt: params.snapshotPatch.updatedAt ?? this.now(),
        };
      }
      this.touchMru(existing);
      return existing;
    }
    if (existing) {
      this.evict(params.key);
    }
    this.evictToFit(Math.max(0, params.maxEntries - 1));
    const targetToken = params.shareTarget ? `share:${shareTargetKey(params.shareTarget)}` : 'owned';
    const baseSnapshot = createEmptySnapshot(params.serverId, params.accountScopeKey, targetToken, params.ws.connected);
    const entry: AggregateWsPoolEntry<T> = {
      key: params.key,
      serverId: params.serverId,
      accountScopeKey: params.accountScopeKey,
      shareTargetKey: targetToken,
      ws: params.ws,
      active: true,
      lastUsedAt: this.now(),
      snapshot: params.snapshotPatch
        ? {
            ...baseSnapshot,
            ...params.snapshotPatch,
            connected: params.ws.connected,
            updatedAt: params.snapshotPatch.updatedAt ?? this.now(),
          }
        : baseSnapshot,
      parkedUnsub: null,
    };
    this.entries.set(params.key, entry);
    return entry;
  }

  park(
    key: string,
    snapshotPatch?: Partial<Omit<AggregateServerSnapshot, 'serverId' | 'accountScopeKey' | 'shareTargetKey'>>,
    maxEntries?: number,
  ): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    entry.active = false;
    if (snapshotPatch) {
      entry.snapshot = {
        ...entry.snapshot,
        ...snapshotPatch,
        connected: entry.ws.connected,
        updatedAt: snapshotPatch.updatedAt ?? this.now(),
      };
    } else {
      entry.snapshot.connected = entry.ws.connected;
    }
    this.touchMru(entry);
    this.attachParkedListeners(entry);
    if (maxEntries !== undefined) {
      this.evictToFit(maxEntries);
    }
    return true;
  }

  prewarm(params: {
    key: string;
    serverId: string;
    accountScopeKey: string;
    shareTarget?: ShareTarget | null;
    maxEntries: number;
    create: () => T;
  }): AggregateWsPoolEntry<T> | null {
    const existing = this.entries.get(params.key);
    if (existing) return existing;
    if (this.entries.size >= params.maxEntries) return null;

    const ws = params.create();
    const targetToken = params.shareTarget ? `share:${shareTargetKey(params.shareTarget)}` : 'owned';
    const entry: AggregateWsPoolEntry<T> = {
      key: params.key,
      serverId: params.serverId,
      accountScopeKey: params.accountScopeKey,
      shareTargetKey: targetToken,
      ws,
      active: false,
      lastUsedAt: 0, // Place at LRU back so prewarmed sockets never outrank actively visited servers.
      snapshot: createEmptySnapshot(params.serverId, params.accountScopeKey, targetToken, ws.connected),
      parkedUnsub: null,
    };
    // Insert at front of LRU map so prewarmed-but-unvisited entries are evicted first on pressure.
    const existingEntries = Array.from(this.entries.entries());
    this.entries.clear();
    this.entries.set(params.key, entry);
    for (const [k, v] of existingEntries) {
      this.entries.set(k, v);
    }
    this.attachParkedListeners(entry);
    ws.connect();
    return entry;
  }

  updateSnapshot(
    key: string,
    updater: (prev: AggregateServerSnapshot) => AggregateServerSnapshot,
  ): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.snapshot = updater(entry.snapshot);
  }

  evict(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    entry.active = false;
    this.detachParkedListeners(entry);
    try { entry.ws.disconnect(); } catch { /* ignore */ }
    return true;
  }

  evictByServer(serverId: string): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.serverId === serverId) {
        if (this.evict(key)) removed += 1;
      }
    }
    return removed;
  }

  evictByAccount(accountScopeKey: string): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.accountScopeKey === accountScopeKey) {
        if (this.evict(key)) removed += 1;
      }
    }
    return removed;
  }

  evictOutsideAccount(accountScopeKey: string): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.accountScopeKey !== accountScopeKey) {
        if (this.evict(key)) removed += 1;
      }
    }
    return removed;
  }

  evictOutsideAuthPrefix(authPrefix: string): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (!entry.accountScopeKey.startsWith(authPrefix)) {
        if (this.evict(key)) removed += 1;
      }
    }
    return removed;
  }

  evictUnlistedOwnedServers(authPrefix: string, keepServerIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.active) continue;
      if (
        entry.accountScopeKey.startsWith(authPrefix)
        && entry.shareTargetKey === 'owned'
        && !keepServerIds.has(entry.serverId)
      ) {
        if (this.evict(key)) removed += 1;
      }
    }
    return removed;
  }

  evictParked(): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.active) continue;
      if (this.evict(key)) removed += 1;
    }
    return removed;
  }

  evictAll(): number {
    const count = this.entries.size;
    for (const key of [...this.entries.keys()]) {
      this.evict(key);
    }
    return count;
  }

  notifyBackgrounded(): void {
    for (const entry of this.entries.values()) {
      if (entry.active) continue;
      try { entry.ws.notifyBackgrounded?.(); } catch { /* ignore */ }
    }
  }

  notifyForegrounded(force = false): void {
    for (const entry of this.entries.values()) {
      if (entry.active) continue;
      try {
        entry.ws.notifyForegrounded?.();
        entry.ws.resumeConnection?.(force);
      } catch { /* ignore */ }
    }
  }

  /** Helper returning navigable main session names from the hot snapshot when usable. */
  hasUsableHotSnapshot(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    return entry.ws.connected || entry.snapshot.sessionsLoaded || entry.snapshot.sessions.some(isNavigableMainSession);
  }
}

export const aggregateWsPool = new AggregateWsPool();

export function resetAggregateWsPoolForTests(): void {
  aggregateWsPool.evictAll();
}

/**
 * Pure LRU updater for cross-server resident `<SessionPane>` entries.
 * Returns `prev` referentially unchanged when contents & ordering match.
 */
export function updateAggregateResidentPanes(
  prev: readonly AggregateResidentTabRef[],
  active: { serverId: string; sessionName: string } | null,
  validKeys: ReadonlySet<string>,
  maxCount: number,
): readonly AggregateResidentTabRef[] {
  const safeMax = Math.max(0, maxCount);
  const filtered: AggregateResidentTabRef[] = [];
  for (const item of prev) {
    if (!validKeys.has(item.key)) continue;
    if (active && item.serverId === active.serverId && item.sessionName === active.sessionName) continue;
    filtered.push(item);
  }
  if (active) {
    const activeKey = buildPaneSessionKey(active.serverId, active.sessionName);
    if (validKeys.has(activeKey)) {
      filtered.push({ serverId: active.serverId, sessionName: active.sessionName, key: activeKey });
    }
  }
  const next = filtered.length > safeMax ? filtered.slice(filtered.length - safeMax) : filtered;
  if (next.length === prev.length && next.every((item, i) => item.key === prev[i]?.key)) {
    return prev;
  }
  return next;
}

/**
 * Owner-token callback registry for per-pane imperative handles
 * (fit/scroll/focus/history). Disposers only delete the entry registered by
 * the same mount generation so an unmounting stale instance never removes a
 * newer instance's handler for the same key.
 */
export class ScopedHandlerRegistry<T> {
  private readonly entries = new Map<string, { token: symbol; value: T }>();

  set(key: string, value: T): () => void {
    const token = Symbol();
    this.entries.set(key, { token, value });
    return () => {
      const current = this.entries.get(key);
      if (current && current.token === token) {
        this.entries.delete(key);
      }
    };
  }

  get(key: string): T | undefined {
    return this.entries.get(key)?.value;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): IterableIterator<string> {
    return this.entries.keys();
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Schedule a pending timeline snapshot flush AFTER the first paint so hot
 * cross-server tab switches are never blocked by synchronous localStorage /
 * sessionStorage serialization before the frame renders.
 */
export function scheduleIdleTimelineFlush(fn: () => void): () => void {
  let cancelled = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    timerId = null;
    if (cancelled) return;
    fn();
  };

  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      if (cancelled) return;
      timerId = setTimeout(run, 0);
    });
  } else {
    timerId = setTimeout(run, 0);
  }

  return () => {
    cancelled = true;
    if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };
}
