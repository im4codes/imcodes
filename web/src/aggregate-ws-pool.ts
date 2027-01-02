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
import {
  ASK_ANSWER_RESOLVED_MSG,
  ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
  type AskAnswerResolvedItem,
} from '@shared/ask-answer.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { MSG_DAEMON_ONLINE, MSG_DAEMON_OFFLINE } from '@shared/ack-protocol.js';
import { SUBSESSION_CREATED_BATCH_MSG } from '@shared/scale-limits.js';
import { isOlderActivityGeneration, type ActivityGenerationLike } from '@shared/session-activity-types.js';
import { getSessionRuntimeType } from '@shared/agent-types.js';
import { isNavigableMainSession, isSubSessionName, mergeSessionListEntry, parseMainSessionName, type IncomingSessionListEntry } from './session-list-merge.js';
import { shareTargetKey, type ShareTarget } from './tab-sharing-ui.js';
import type { ServerMessage } from './ws-client.js';
import type { SessionInfo } from './types.js';
import type { SubSession } from './hooks/useSubSessions.js';

export const AGGREGATE_WS_POOL_MAX_DESKTOP = 6;
export const AGGREGATE_WS_POOL_MAX_MOBILE = 4;
export const AGGREGATE_PANE_RESIDENT_MAX_DESKTOP = 8;
export const AGGREGATE_PANE_RESIDENT_MAX_MOBILE = 4;

// Callback registry avoids a static import cycle through live-control -> useTimeline -> session-usage-store -> aggregate-ws-pool.
const aggregateWsReconnectListeners = new Set<() => void>();

export function registerAggregateWsReconnectListener(listener: () => void): () => void {
  aggregateWsReconnectListeners.add(listener);
  return () => {
    aggregateWsReconnectListeners.delete(listener);
  };
}

/** Minimal structural contract satisfied by `WsClient` (also enables clean unit testing). */
export interface AggregatePooledWsLike {
  readonly connected: boolean;
  readonly connecting?: boolean;
  connect(): void;
  disconnect(): void;
  onMessage(handler: (msg: ServerMessage) => void): () => void;
  onLatency(fn: ((ms: number) => void) | null): void;
  requestSessionList?(): void;
  requestAskResolvedSnapshot?(): void;
  getExplicitAccountUserId?(): string | null | undefined;
  notifyBackgrounded?(): void;
  notifyForegrounded?(): void;
  resumeConnection?(force?: boolean): void;
  targetsServer?(serverId: string): boolean;
  getExternalRelayOrigin?(): string | null;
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
  readonly externalRelayOrigin: string | null;
  readonly shareTargetKey: string;
  readonly ws: T;
  active: boolean;
  lastUsedAt: number;
  snapshot: AggregateServerSnapshot;
  parkedUnsub: (() => void) | null;
  onBackgroundRefreshSubSessions: (() => void) | null;
  onBackgroundReady: (() => void) | null;
  subSessionRefreshId: number;
  inFlightSubSessionEvents: Map<number, ServerMessage[]>;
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

export interface PaneSessionKeyScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  shareTargetKey?: string | null;
}

function normalizePaneRelayOrigin(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function buildPaneSessionKey(
  serverId: string | null | undefined,
  sessionName: string,
  scope?: string | PaneSessionKeyScope | null,
): string {
  const base = `${serverId ?? ''}\0${sessionName}`;
  if (!scope) return base;
  if (typeof scope === 'string') {
    const relay = normalizePaneRelayOrigin(scope);
    return relay ? `${relay}\u0001${base}` : base;
  }
  const relay = normalizePaneRelayOrigin(scope.externalRelayOrigin);
  const account = typeof scope.accountUserId === 'string' ? scope.accountUserId.trim() : '';
  const share = typeof scope.shareTargetKey === 'string' ? scope.shareTargetKey.trim() : '';
  if (!relay && !account && !share) return base;
  return `${relay}\u0002${account}\u0002${share}\u0001${base}`;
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

function isSubSessionSyncMessage(msg: ServerMessage): boolean {
  return (
    msg.type === 'subsession.created'
    || msg.type === SUBSESSION_CREATED_BATCH_MSG
    || msg.type === 'subsession.removed'
    || msg.type === 'subsession.sync'
  );
}

function applySubSessionEventToSnapshot(
  snap: AggregateServerSnapshot,
  serverId: string,
  msg: ServerMessage,
): boolean {
  if (msg.type === 'subsession.created' || msg.type === SUBSESSION_CREATED_BATCH_MSG) {
    const rawItems: Array<Record<string, unknown>> = msg.type === SUBSESSION_CREATED_BATCH_MSG
      ? (Array.isArray((msg as { items?: unknown }).items) ? ((msg as { items: Array<Record<string, unknown>> }).items) : [])
      : [msg as unknown as Record<string, unknown>];
    const validItems = rawItems.filter((item) => item && typeof item.id === 'string' && item.id.length > 0);
    if (validItems.length === 0) return false;
    const now = Date.now();
    const next = [...snap.subSessions];
    let changed = false;
    for (const m of validItems) {
      const id = m.id as string;
      const incomingGen = m.activityGeneration as ActivityGenerationLike | undefined;
      const isIncog = m.incognito === true;
      const idx = next.findIndex((s) => s.id === id);
      if (idx >= 0) {
        const existing = next[idx]!;
        if (isOlderActivityGeneration(incomingGen, existing.activityGeneration)) continue;
        next[idx] = {
          ...existing,
          ...(isIncog || existing.incognito ? { incognito: true, serverId } : {}),
          ...(typeof m.sessionType === 'string' ? { type: m.sessionType } : {}),
          ...(m.runtimeType != null
            ? { runtimeType: m.runtimeType as SubSession['runtimeType'] }
            : typeof m.sessionType === 'string'
              ? { runtimeType: getSessionRuntimeType(m.sessionType) }
              : {}),
          ...(m.providerId !== undefined ? { providerId: m.providerId as string | null } : {}),
          ...((isIncog || existing.incognito)
            ? { providerSessionId: null }
            : (m.providerSessionId !== undefined ? { providerSessionId: m.providerSessionId as string | null } : {})),
          ...(m.state != null ? { state: m.state as SubSession['state'] } : {}),
          ...(m.cwd !== undefined ? { cwd: m.cwd as string | null } : {}),
          ...(m.label !== undefined ? { label: m.label as string | null } : {}),
          ...(m.ccPresetId !== undefined ? { ccPresetId: m.ccPresetId as string | null } : {}),
          ...(m.requestedModel !== undefined ? { requestedModel: m.requestedModel as string | null } : {}),
          ...(m.activeModel !== undefined ? { activeModel: m.activeModel as string | null } : {}),
          ...(m.modelDisplay !== undefined ? { modelDisplay: m.modelDisplay as string | null } : {}),
          ...(m.executionCloneKind !== undefined ? { executionCloneKind: m.executionCloneKind as string | null } : {}),
          ...(m.parentRunId !== undefined ? { parentRunId: m.parentRunId as string | null } : {}),
          ...(m.transportConfig !== undefined ? { transportConfig: m.transportConfig as Record<string, unknown> | null } : {}),
          ...(m.supervisionMode !== undefined ? { supervisionMode: m.supervisionMode as SubSession['supervisionMode'] } : {}),
          ...(incomingGen !== undefined ? { activityGeneration: incomingGen } : {}),
          updatedAt: now,
        };
        changed = true;
      } else {
        const sessionType = typeof m.sessionType === 'string' ? m.sessionType : 'shell';
        next.push({
          id,
          serverId,
          type: sessionType,
          sessionName: typeof m.sessionName === 'string' && m.sessionName ? m.sessionName : `deck_sub_${id}`,
          runtimeType: (m.runtimeType as SubSession['runtimeType']) ?? getSessionRuntimeType(sessionType),
          providerId: (m.providerId as string | null | undefined) ?? null,
          providerSessionId: isIncog ? null : ((m.providerSessionId as string | null | undefined) ?? null),
          shellBin: (m.shellBin as string | null | undefined) ?? null,
          cwd: (m.cwd as string | null | undefined) ?? null,
          label: (m.label as string | null | undefined) ?? null,
          closedAt: null,
          ccSessionId: (m.ccSessionId as string | null | undefined) ?? null,
          geminiSessionId: (m.geminiSessionId as string | null | undefined) ?? null,
          ccPresetId: (m.ccPresetId as string | null | undefined) ?? null,
          parentSession: (m.parentSession as string | null | undefined) ?? null,
          description: (m.description as string | null | undefined) ?? null,
          createdAt: now,
          updatedAt: now,
          state: (typeof m.state === 'string' ? m.state : 'idle') as SubSession['state'],
          ...(isIncog ? { incognito: true } : {}),
          ...(incomingGen !== undefined ? { activityGeneration: incomingGen } : {}),
          requestedModel: (m.requestedModel as string | null | undefined) ?? null,
          activeModel: (m.activeModel as string | null | undefined) ?? (m.modelDisplay as string | null | undefined) ?? null,
          modelDisplay: (m.modelDisplay as string | null | undefined) ?? null,
          executionCloneKind: (m.executionCloneKind as string | null | undefined) ?? null,
          parentRunId: (m.parentRunId as string | null | undefined) ?? null,
          transportConfig: (m.transportConfig as Record<string, unknown> | null | undefined) ?? null,
          supervisionMode: (m.supervisionMode as SubSession['supervisionMode']) ?? null,
        });
        changed = true;
      }
    }
    if (changed) {
      snap.subSessions = next;
      snap.updatedAt = now;
    }
    return changed;
  }

  if (msg.type === 'subsession.removed') {
    const m = msg as { id?: unknown; sessionName?: unknown };
    const rawSession = typeof m.sessionName === 'string' ? m.sessionName : '';
    const removedId = typeof m.id === 'string' && m.id
      ? m.id
      : (rawSession.startsWith('deck_sub_') ? rawSession.slice('deck_sub_'.length) : '');
    if (!removedId) return false;
    const filtered = snap.subSessions.filter((s) => s.id !== removedId);
    if (filtered.length !== snap.subSessions.length) {
      snap.subSessions = filtered;
      snap.updatedAt = Date.now();
      return true;
    }
    return false;
  }

  if (msg.type === 'subsession.sync') {
    const m = msg as unknown as Record<string, unknown>;
    const id = typeof m.id === 'string' ? m.id : '';
    if (!id) return false;
    const idx = snap.subSessions.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    const existing = snap.subSessions[idx]!;
    const incomingGen = m.activityGeneration as ActivityGenerationLike | undefined;
    if (isOlderActivityGeneration(incomingGen, existing.activityGeneration)) return false;
    const next = [...snap.subSessions];
    next[idx] = {
      ...existing,
      ...(m.incognito === true || existing.incognito ? { incognito: true } : {}),
      ...(typeof m.state === 'string' ? { state: m.state as SubSession['state'] } : {}),
      ...(m.cwd !== undefined ? { cwd: m.cwd as string | null } : {}),
      ...(m.label !== undefined ? { label: m.label as string | null } : {}),
      ...(m.ccPresetId !== undefined ? { ccPresetId: m.ccPresetId as string | null } : {}),
      ...(m.requestedModel !== undefined ? { requestedModel: m.requestedModel as string | null } : {}),
      ...(m.activeModel !== undefined ? { activeModel: m.activeModel as string | null } : {}),
      ...(m.modelDisplay !== undefined ? { modelDisplay: m.modelDisplay as string | null } : {}),
      ...(m.executionCloneKind !== undefined ? { executionCloneKind: m.executionCloneKind as string | null } : {}),
      ...(m.parentRunId !== undefined ? { parentRunId: m.parentRunId as string | null } : {}),
      ...(m.transportConfig !== undefined ? { transportConfig: m.transportConfig as Record<string, unknown> | null } : {}),
      ...(m.supervisionMode !== undefined ? { supervisionMode: m.supervisionMode as SubSession['supervisionMode'] } : {}),
      ...(incomingGen !== undefined ? { activityGeneration: incomingGen } : {}),
      updatedAt: Date.now(),
    };
    snap.subSessions = next;
    snap.updatedAt = Date.now();
    return true;
  }

  return false;
}

function applyBackgroundMessageToSnapshot<T extends AggregatePooledWsLike>(
  entry: AggregateWsPoolEntry<T>,
  msg: ServerMessage,
  onUnauthorized: () => void,
  onAskResolved?: ((serverId: string, item: AskAnswerResolvedItem, explicitAccountUserId: string | null) => void) | null,
): void {
  const snap = entry.snapshot;
  if (msg.type === ASK_ANSWER_RESOLVED_MSG) {
    if (onAskResolved) {
      const explicitAccountUserId = entry.ws.getExplicitAccountUserId?.() ?? null;
      try { onAskResolved(entry.serverId, msg, explicitAccountUserId); } catch { /* best-effort */ }
    }
    return;
  }
  if (msg.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG) {
    if (onAskResolved && Array.isArray(msg.items)) {
      const explicitAccountUserId = entry.ws.getExplicitAccountUserId?.() ?? null;
      for (const item of msg.items) {
        try { onAskResolved(entry.serverId, item, explicitAccountUserId); } catch { /* best-effort */ }
      }
    }
    return;
  }
  if (
    msg.type === 'command.ack'
    && (msg.status === 'accepted' || msg.status === 'accepted_legacy')
    && typeof msg.session === 'string'
    && msg.session
    && (msg.askToolUseId || msg.askQuestionEventId)
  ) {
    if (onAskResolved) {
      const explicitAccountUserId = entry.ws.getExplicitAccountUserId?.() ?? null;
      try {
        onAskResolved(entry.serverId, {
          sessionName: msg.session,
          ...(msg.askToolUseId ? { toolUseId: msg.askToolUseId } : {}),
          ...(msg.askQuestionEventId ? { eventId: msg.askQuestionEventId } : {}),
          disposition: 'answered',
          resolvedAt: Date.now(),
        }, explicitAccountUserId);
      } catch { /* best-effort */ }
    }
    return;
  }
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
      try { entry.ws.requestAskResolvedSnapshot?.(); } catch { /* best-effort */ }
      for (const listener of aggregateWsReconnectListeners) {
        try { listener(); } catch { /* best-effort */ }
      }
      if (entry.onBackgroundRefreshSubSessions) {
        try { entry.onBackgroundRefreshSubSessions(); } catch { /* best-effort */ }
      }
      if (entry.onBackgroundReady) {
        try { entry.onBackgroundReady(); } catch { /* best-effort */ }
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
    if (entry.onBackgroundReady) {
      try { entry.onBackgroundReady(); } catch { /* best-effort */ }
    }
    return;
  }

  if (isSubSessionSyncMessage(msg)) {
    if (entry.inFlightSubSessionEvents.size > 0) {
      for (const buffer of entry.inFlightSubSessionEvents.values()) {
        buffer.push(msg);
      }
    }
    applySubSessionEventToSnapshot(snap, entry.serverId, msg);
    return;
  }

  if (msg.type === MSG_DAEMON_ONLINE || msg.type === DAEMON_MSG.RECONNECTED) {
    snap.daemonOnline = true;
    snap.updatedAt = Date.now();
    if (msg.type === DAEMON_MSG.RECONNECTED) {
      try { entry.ws.requestSessionList?.(); } catch { /* best-effort */ }
      if (entry.onBackgroundRefreshSubSessions) {
        try { entry.onBackgroundRefreshSubSessions(); } catch { /* best-effort */ }
      }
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
  private askResolvedListener: ((serverId: string, item: AskAnswerResolvedItem, explicitAccountUserId: string | null) => void) | null = null;
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  /** Subscribe to cross-device ask.question resolution events received on parked pooled sockets. */
  setAskResolvedListener(
    listener: ((serverId: string, item: AskAnswerResolvedItem, explicitAccountUserId: string | null) => void) | null,
  ): void {
    this.askResolvedListener = listener;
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
    entry.onBackgroundReady = null;
    entry.subSessionRefreshId += 1;
    entry.inFlightSubSessionEvents.clear();
    if (entry.parkedUnsub) {
      try { entry.parkedUnsub(); } catch { /* ignore */ }
      entry.parkedUnsub = null;
    }
    try { entry.ws.onLatency(null); } catch { /* ignore */ }
  }

  private attachParkedListeners(entry: AggregateWsPoolEntry<T>): void {
    this.detachParkedListeners(entry);
    entry.parkedUnsub = entry.ws.onMessage((msg) => {
      applyBackgroundMessageToSnapshot(
        entry,
        msg,
        () => {
          this.evict(entry.key);
        },
        this.askResolvedListener,
      );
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
    externalRelayOrigin?: string | null;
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
    const rawRelay = params.externalRelayOrigin !== undefined
      ? params.externalRelayOrigin
      : (ws.getExternalRelayOrigin?.() ?? null);
    const normalizedEntryRelay = normalizePaneRelayOrigin(rawRelay) || null;
    const targetToken = params.shareTarget ? `share:${shareTargetKey(params.shareTarget)}` : 'owned';
    const entry: AggregateWsPoolEntry<T> = {
      key: params.key,
      serverId: params.serverId,
      accountScopeKey: params.accountScopeKey,
      externalRelayOrigin: normalizedEntryRelay,
      shareTargetKey: targetToken,
      ws,
      active: true,
      lastUsedAt: this.now(),
      snapshot: createEmptySnapshot(params.serverId, params.accountScopeKey, targetToken, ws.connected),
      parkedUnsub: null,
      onBackgroundRefreshSubSessions: null,
      onBackgroundReady: null,
      subSessionRefreshId: 0,
      inFlightSubSessionEvents: new Map(),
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
    const rawRelay = params.ws.getExternalRelayOrigin?.() ?? null;
    const entry: AggregateWsPoolEntry<T> = {
      key: params.key,
      serverId: params.serverId,
      accountScopeKey: params.accountScopeKey,
      externalRelayOrigin: normalizePaneRelayOrigin(rawRelay) || null,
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
      onBackgroundRefreshSubSessions: null,
      onBackgroundReady: null,
      subSessionRefreshId: 0,
      inFlightSubSessionEvents: new Map(),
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
    externalRelayOrigin?: string | null;
    shareTarget?: ShareTarget | null;
    maxEntries: number;
    create: () => T;
  }): AggregateWsPoolEntry<T> | null {
    const existing = this.entries.get(params.key);
    if (existing) return existing;
    if (this.entries.size >= params.maxEntries) return null;

    const ws = params.create();
    const rawRelay = params.externalRelayOrigin !== undefined
      ? params.externalRelayOrigin
      : (ws.getExternalRelayOrigin?.() ?? null);
    const targetToken = params.shareTarget ? `share:${shareTargetKey(params.shareTarget)}` : 'owned';
    const entry: AggregateWsPoolEntry<T> = {
      key: params.key,
      serverId: params.serverId,
      accountScopeKey: params.accountScopeKey,
      externalRelayOrigin: normalizePaneRelayOrigin(rawRelay) || null,
      shareTargetKey: targetToken,
      ws,
      active: false,
      lastUsedAt: 0, // Place at LRU back so prewarmed sockets never outrank actively visited servers.
      snapshot: createEmptySnapshot(params.serverId, params.accountScopeKey, targetToken, ws.connected),
      parkedUnsub: null,
      onBackgroundRefreshSubSessions: null,
      onBackgroundReady: null,
      subSessionRefreshId: 0,
      inFlightSubSessionEvents: new Map(),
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

  setBackgroundSubSessionRefresher(key: string, refresher: (() => void) | null): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.onBackgroundRefreshSubSessions = refresher;
  }

  setBackgroundReadyListener(key: string, listener: (() => void) | null): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.onBackgroundReady = listener;
  }

  /**
   * Reconcile a parked pool entry's sub-sessions against the HTTP catalog
   * without dropping live WS state, incognito sessions, or newer in-flight WS
   * mutations. Responses for evicted, replaced, superseded, or cross-account
   * entries are discarded silently.
   */
  refreshParkedSubSessions<TData extends { id: string }>(
    key: string,
    params: {
      load: () => Promise<readonly TData[]>;
      mergeItem: (loaded: TData, existing?: SubSession) => SubSession;
      isStillValid?: () => boolean;
    },
  ): Promise<boolean> {
    const entry = this.entries.get(key);
    if (!entry || entry.active) return Promise.resolve(false);
    if (params.isStillValid && !params.isStillValid()) return Promise.resolve(false);
    const requestWs = entry.ws;
    const requestAccountScopeKey = entry.accountScopeKey;
    const requestServerId = entry.serverId;
    const refreshId = ++entry.subSessionRefreshId;
    entry.inFlightSubSessionEvents.clear();
    const inFlightEvents: ServerMessage[] = [];
    entry.inFlightSubSessionEvents.set(refreshId, inFlightEvents);
    return params.load()
      .then((list) => {
        const current = this.entries.get(key);
        if (
          !current
          || current !== entry
          || current.active
          || current.ws !== requestWs
          || current.accountScopeKey !== requestAccountScopeKey
          || current.subSessionRefreshId !== refreshId
        ) {
          return false;
        }
        if (params.isStillValid && !params.isStillValid()) {
          current.inFlightSubSessionEvents.delete(refreshId);
          return false;
        }
        const previousById = new Map(current.snapshot.subSessions.map((existing) => [existing.id, existing] as const));
        const loaded = list.map((item) => params.mergeItem(item, previousById.get(item.id)));
        const loadedIds = new Set(loaded.map((item) => item.id));
        const preservedIncognito = current.snapshot.subSessions.filter(
          (existing) => existing.incognito === true && !loadedIds.has(existing.id),
        );
        const nextSnapshot: AggregateServerSnapshot = {
          ...current.snapshot,
          subSessions: preservedIncognito.length > 0 ? [...loaded, ...preservedIncognito] : loaded,
          subSessionsLoaded: true,
          updatedAt: this.now(),
        };
        for (const ev of inFlightEvents) {
          applySubSessionEventToSnapshot(nextSnapshot, requestServerId, ev);
        }
        current.snapshot = nextSnapshot;
        current.inFlightSubSessionEvents.delete(refreshId);
        return true;
      })
      .catch(() => {
        const current = this.entries.get(key);
        if (current === entry) {
          current.inFlightSubSessionEvents.delete(refreshId);
        }
        return false;
      });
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

  evictByServer(
    serverId: string,
    scope?: {
      accountScopeKey?: string | null;
      authPrefix?: string | null;
      externalRelayOrigin?: string | null;
      primaryRelayOrigin?: string | null;
    },
  ): number {
    const hasExplicitRelay = scope !== undefined
      && Object.prototype.hasOwnProperty.call(scope, 'externalRelayOrigin')
      && scope.externalRelayOrigin !== undefined;
    const normalizedRelay = hasExplicitRelay ? (normalizePaneRelayOrigin(scope?.externalRelayOrigin) || null) : null;
    const normalizedPrimary = scope?.primaryRelayOrigin ? (normalizePaneRelayOrigin(scope.primaryRelayOrigin) || null) : null;
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.serverId !== serverId) continue;
      if (scope?.accountScopeKey !== undefined && scope.accountScopeKey !== null && entry.accountScopeKey !== scope.accountScopeKey) {
        continue;
      }
      if (scope?.authPrefix !== undefined && scope.authPrefix !== null && !entry.accountScopeKey.startsWith(scope.authPrefix)) {
        continue;
      }
      if (hasExplicitRelay) {
        const entryBaseUrl = normalizePaneRelayOrigin(entry.accountScopeKey.split('#')[0] ?? '') || null;
        const entryRelay = entry.externalRelayOrigin ?? (
          normalizedPrimary && entryBaseUrl && entryBaseUrl !== normalizedPrimary ? entryBaseUrl : null
        );
        if (normalizedRelay === null) {
          // Explicit null means primary relay only: keep external-relay entries intact.
          if (entryRelay !== null) continue;
        } else {
          // Explicit external relay origin: match entryRelay or accountScopeKey baseUrl.
          if (entryRelay !== normalizedRelay && entryBaseUrl !== normalizedRelay) continue;
        }
      }
      if (this.evict(key)) removed += 1;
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

  /** Evict entries whose `accountScopeKey` does not match any prefix in `allowedPrefixes`. */
  evictOutsideAllowedAuthPrefixes(allowedPrefixes: ReadonlySet<string>): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      let allowed = false;
      for (const prefix of allowedPrefixes) {
        if (entry.accountScopeKey.startsWith(prefix)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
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

  /**
   * Multi-relay counterpart of `evictUnlistedOwnedServers`: for each scope prefix
   * in `keepByScopePrefix`, evict parked owned entries whose `serverId` is no
   * longer listed under that scope. Entries under other scopes are untouched.
   */
  evictUnlistedOwnedServersMultiScope(
    keepByScopePrefix: ReadonlyMap<string, ReadonlySet<string>>,
  ): number {
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.active || entry.shareTargetKey !== 'owned') continue;
      for (const [scopePrefix, keepServerIds] of keepByScopePrefix.entries()) {
        if (entry.accountScopeKey.startsWith(scopePrefix) && !keepServerIds.has(entry.serverId)) {
          if (this.evict(key)) removed += 1;
          break;
        }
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
        if (entry.ws.connected) {
          entry.ws.requestAskResolvedSnapshot?.();
        }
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
  aggregateWsPool.setAskResolvedListener(null);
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
 * Add idle-prewarmed tabs at the LRU back (before actively visited entries)
 * without exceeding `maxCount` or disturbing MRU order of visited tabs.
 */
export function prewarmAggregateResidentPanes(
  prev: readonly AggregateResidentTabRef[],
  candidates: ReadonlyArray<{ serverId: string; sessionName: string }>,
  validKeys: ReadonlySet<string>,
  maxCount: number,
): readonly AggregateResidentTabRef[] {
  const safeMax = Math.max(0, maxCount);
  const filtered = prev.filter((item) => validKeys.has(item.key));
  if (filtered.length >= safeMax) {
    return filtered.length === prev.length ? prev : filtered;
  }
  const existingKeys = new Set(filtered.map((item) => item.key));
  const additions: AggregateResidentTabRef[] = [];
  for (const cand of candidates) {
    if (filtered.length + additions.length >= safeMax) break;
    const key = buildPaneSessionKey(cand.serverId, cand.sessionName);
    if (!validKeys.has(key) || existingKeys.has(key)) continue;
    existingKeys.add(key);
    additions.push({ serverId: cand.serverId, sessionName: cand.sessionName, key });
  }
  if (additions.length === 0) {
    return filtered.length === prev.length ? prev : filtered;
  }
  return [...additions, ...filtered];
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
