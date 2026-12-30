import { sendSessionViaHttpOptionalScope, type SessionSendClient } from '../session-send-transport.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import {
  isTerminalSessionSendError,
  normalizeSendScopeRelay,
} from './send-error-classification.js';

export const MAX_OUTBOX_ENTRIES_PER_SCOPE = 100;
export const RECONNECT_OUTBOX_BACKOFF_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export interface ReconnectSendScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
  sessionName: string;
}

export interface ReconnectOutboxEntry {
  commandId: string;
  scopeKey: string;
  externalRelayOrigin: string | null;
  accountUserId: string | null;
  serverId: string | null;
  sessionName: string;
  text: string;
  extra: Record<string, unknown>;
  uiLocale?: string;
  attachments?: Array<Record<string, unknown>>;
  transportQueuedMode?: boolean;
  queuedAfterVersion?: number;
  queuedAtMs: number;
  enqueuedSeq: number;
  attempts: number;
  nextRetryAtMs: number;
  inFlight: boolean;
  lastTransport?: 'ws' | 'http';
  lastSentAtMs?: number;
  httpAccepted?: boolean;
}

export interface ReconnectOutboxEnqueueInput {
  scope: ReconnectSendScope;
  commandId: string;
  text: string;
  extra?: Record<string, unknown>;
  uiLocale?: string;
  attachments?: Array<Record<string, unknown>>;
  transportQueuedMode?: boolean;
  queuedAfterVersion?: number;
  queuedAtMs?: number;
  initialNextRetryAtMs?: number;
  lastTransport?: 'ws' | 'http';
  httpAccepted?: boolean;
  onTerminalError?: (commandId: string, err: unknown) => void;
  onHttpSuccess?: (commandId: string) => void;
  onDispatched?: (commandId: string, transport: 'ws' | 'http') => void;
}

export interface ReconnectOutboxWsClient extends SessionSendClient {
  connected?: boolean;
}

export interface ReconnectOutboxFlushOptions {
  /** Force re-dispatch of previously in-flight WS frames after a reconnect. */
  force?: boolean;
  /** Skip HTTP fallback when offline or waiting specifically for WS. */
  wsOnly?: boolean;
  /** Optional explicit WS override; otherwise uses the registered scope WS if any. */
  ws?: ReconnectOutboxWsClient | null;
  /** Called if a queued send receives a genuine terminal error. */
  onTerminalError?: (commandId: string, err: unknown, scopeKey: string) => void;
  /** Called when HTTP fallback succeeds for a queued entry. */
  onHttpSuccess?: (commandId: string, scopeKey: string) => void;
  /** Called when an entry is dispatched over WS or HTTP. */
  onDispatched?: (commandId: string, transport: 'ws' | 'http', scopeKey: string) => void;
}

interface OutboxCallbacks {
  onTerminalError?: (commandId: string, err: unknown) => void;
  onHttpSuccess?: (commandId: string) => void;
  onDispatched?: (commandId: string, transport: 'ws' | 'http') => void;
}

const EMPTY_ENTRIES: readonly ReconnectOutboxEntry[] = Object.freeze([]);

const entriesByCommandId = new Map<string, ReconnectOutboxEntry>();
const commandIdsByScope = new Map<string, string[]>();
const callbacksByCommandId = new Map<string, OutboxCallbacks>();
const scopeSnapshotCache = new Map<string, readonly ReconnectOutboxEntry[]>();
const scopeListeners = new Map<string, Set<() => void>>();
const registeredWsByScope = new Map<string, ReconnectOutboxWsClient>();
const flushingScopes = new Set<string>();

let nextEnqueuedSeq = 1;
let backoffTimer: ReturnType<typeof setTimeout> | null = null;
let onlineListenerAttached = false;

export function makeReconnectSendScopeKey(scope: ReconnectSendScope): string {
  const relay = normalizeSendScopeRelay(scope.externalRelayOrigin) ?? '';
  const account = scope.accountUserId ?? '';
  const server = scope.serverId ?? '';
  return JSON.stringify([relay, account, server, scope.sessionName]);
}

function makeTargetPrefix(target: Omit<ReconnectSendScope, 'sessionName'>): {
  relay: string | null;
  account: string | null | undefined;
  server: string | null;
} {
  return {
    relay: normalizeSendScopeRelay(target.externalRelayOrigin),
    account: target.accountUserId,
    server: target.serverId ?? null,
  };
}

function matchesTarget(
  entry: ReconnectOutboxEntry,
  target: { relay: string | null; account: string | null | undefined; server: string | null },
): boolean {
  if (entry.externalRelayOrigin !== target.relay) return false;
  if (entry.serverId !== target.server) return false;
  if (target.account !== undefined && entry.accountUserId !== target.account) return false;
  return true;
}

function buildPayload(entry: ReconnectOutboxEntry): Record<string, unknown> {
  return {
    sessionName: entry.sessionName,
    text: entry.text,
    ...entry.extra,
    ...(entry.uiLocale ? { uiLocale: entry.uiLocale } : {}),
    commandId: entry.commandId,
  };
}

function backoffDelayForAttempt(attempts: number): number {
  const idx = Math.max(0, Math.min(attempts, RECONNECT_OUTBOX_BACKOFF_DELAYS_MS.length - 1));
  return RECONNECT_OUTBOX_BACKOFF_DELAYS_MS[idx]!;
}

function invalidateScopeSnapshot(scopeKey: string): void {
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) {
    scopeSnapshotCache.set(scopeKey, EMPTY_ENTRIES);
  } else {
    const list: ReconnectOutboxEntry[] = [];
    for (const id of ids) {
      const entry = entriesByCommandId.get(id);
      if (entry) list.push(entry);
    }
    list.sort((a, b) => a.enqueuedSeq - b.enqueuedSeq);
    scopeSnapshotCache.set(scopeKey, list.length > 0 ? Object.freeze(list) : EMPTY_ENTRIES);
  }
  const listeners = scopeListeners.get(scopeKey);
  if (listeners) {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Keep other listeners running.
      }
    }
  }
}

function clearBackoffTimer(): void {
  if (backoffTimer !== null) {
    clearTimeout(backoffTimer);
    backoffTimer = null;
  }
}

function handleBrowserOnline(): void {
  if (entriesByCommandId.size === 0) {
    detachOnlineListenerIfIdle();
    return;
  }
  const scopeKeys = [...commandIdsByScope.keys()];
  for (const scopeKey of scopeKeys) {
    void flushReconnectOutboxForScopeKey(scopeKey, { force: true });
  }
}

function attachOnlineListenerIfNeeded(): void {
  if (onlineListenerAttached) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  window.addEventListener('online', handleBrowserOnline);
  onlineListenerAttached = true;
}

function detachOnlineListenerIfIdle(): void {
  if (!onlineListenerAttached || entriesByCommandId.size > 0) return;
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('online', handleBrowserOnline);
  }
  onlineListenerAttached = false;
}

function scheduleNextBackoffTimer(): void {
  clearBackoffTimer();
  if (entriesByCommandId.size === 0) {
    detachOnlineListenerIfIdle();
    return;
  }
  attachOnlineListenerIfNeeded();

  let earliestDueMs = Number.POSITIVE_INFINITY;
  for (const entry of entriesByCommandId.values()) {
    if (entry.inFlight || entry.httpAccepted) continue;
    if (entry.nextRetryAtMs < earliestDueMs) earliestDueMs = entry.nextRetryAtMs;
  }
  if (!Number.isFinite(earliestDueMs)) return;

  const delayMs = Math.max(50, earliestDueMs - Date.now());
  backoffTimer = setTimeout(() => {
    backoffTimer = null;
    const now = Date.now();
    const dueScopeKeys = new Set<string>();
    for (const entry of entriesByCommandId.values()) {
      if (entry.inFlight || entry.httpAccepted) continue;
      if (entry.nextRetryAtMs <= now + 10) {
        dueScopeKeys.add(entry.scopeKey);
      }
    }
    for (const scopeKey of dueScopeKeys) {
      void flushReconnectOutboxForScopeKey(scopeKey);
    }
    scheduleNextBackoffTimer();
  }, delayMs);
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function getReconnectOutboxEntries(scope: ReconnectSendScope): readonly ReconnectOutboxEntry[] {
  const scopeKey = makeReconnectSendScopeKey(scope);
  return scopeSnapshotCache.get(scopeKey) ?? EMPTY_ENTRIES;
}

export function getReconnectOutboxEntriesByScopeKey(scopeKey: string): readonly ReconnectOutboxEntry[] {
  return scopeSnapshotCache.get(scopeKey) ?? EMPTY_ENTRIES;
}

export function hasReconnectOutboxEntry(commandId: string): boolean {
  return entriesByCommandId.has(commandId);
}

export function getReconnectOutboxEntry(commandId: string): ReconnectOutboxEntry | undefined {
  return entriesByCommandId.get(commandId);
}

export function getReconnectOutboxSize(): number {
  return entriesByCommandId.size;
}

export function subscribeReconnectOutboxScope(scope: ReconnectSendScope, listener: () => void): () => void {
  const scopeKey = makeReconnectSendScopeKey(scope);
  let listeners = scopeListeners.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    scopeListeners.set(scopeKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = scopeListeners.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) scopeListeners.delete(scopeKey);
  };
}

export function registerReconnectOutboxWs(scope: ReconnectSendScope, ws: ReconnectOutboxWsClient | null | undefined): () => void {
  const scopeKey = makeReconnectSendScopeKey(scope);
  if (!ws) return () => {};
  registeredWsByScope.set(scopeKey, ws);
  return () => {
    if (registeredWsByScope.get(scopeKey) === ws) {
      registeredWsByScope.delete(scopeKey);
    }
  };
}

export function enqueueReconnectOutboxEntry(input: ReconnectOutboxEnqueueInput): ReconnectOutboxEntry {
  const relay = normalizeSendScopeRelay(input.scope.externalRelayOrigin);
  const account = input.scope.accountUserId ?? null;
  const server = input.scope.serverId ?? null;
  const scopeKey = makeReconnectSendScopeKey({
    externalRelayOrigin: relay,
    accountUserId: account,
    serverId: server,
    sessionName: input.scope.sessionName,
  });

  const existing = entriesByCommandId.get(input.commandId);
  if (existing) {
    // Merge callbacks if caller attaches new ones, preserve FIFO seq and original payload.
    const prevCb = callbacksByCommandId.get(input.commandId) ?? {};
    callbacksByCommandId.set(input.commandId, {
      onTerminalError: input.onTerminalError ?? prevCb.onTerminalError,
      onHttpSuccess: input.onHttpSuccess ?? prevCb.onHttpSuccess,
      onDispatched: input.onDispatched ?? prevCb.onDispatched,
    });
    if (input.httpAccepted && !existing.httpAccepted) {
      const updated: ReconnectOutboxEntry = { ...existing, httpAccepted: true, inFlight: false, lastTransport: 'http' };
      entriesByCommandId.set(input.commandId, updated);
      invalidateScopeSnapshot(scopeKey);
      scheduleNextBackoffTimer();
      return updated;
    }
    return existing;
  }

  const now = Date.now();
  const entry: ReconnectOutboxEntry = {
    commandId: input.commandId,
    scopeKey,
    externalRelayOrigin: relay,
    accountUserId: account,
    serverId: server,
    sessionName: input.scope.sessionName,
    text: input.text,
    extra: input.extra ? { ...input.extra } : {},
    ...(input.uiLocale ? { uiLocale: input.uiLocale } : {}),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments.map((a) => ({ ...a })) } : {}),
    ...(input.transportQueuedMode ? { transportQueuedMode: true } : {}),
    ...(input.queuedAfterVersion !== undefined ? { queuedAfterVersion: input.queuedAfterVersion } : {}),
    queuedAtMs: input.queuedAtMs ?? now,
    enqueuedSeq: nextEnqueuedSeq++,
    attempts: 0,
    nextRetryAtMs: input.initialNextRetryAtMs ?? (now + RECONNECT_OUTBOX_BACKOFF_DELAYS_MS[0]!),
    inFlight: false,
    ...(input.lastTransport ? { lastTransport: input.lastTransport } : {}),
    ...(input.httpAccepted ? { httpAccepted: true } : {}),
  };

  let ids = commandIdsByScope.get(scopeKey);
  if (!ids) {
    ids = [];
    commandIdsByScope.set(scopeKey, ids);
  }
  ids.push(entry.commandId);
  entriesByCommandId.set(entry.commandId, entry);
  if (input.onTerminalError || input.onHttpSuccess || input.onDispatched) {
    callbacksByCommandId.set(entry.commandId, {
      onTerminalError: input.onTerminalError,
      onHttpSuccess: input.onHttpSuccess,
      onDispatched: input.onDispatched,
    });
  }

  while (ids.length > MAX_OUTBOX_ENTRIES_PER_SCOPE) {
    const evictedId = ids.shift();
    if (evictedId) {
      entriesByCommandId.delete(evictedId);
      callbacksByCommandId.delete(evictedId);
    }
  }

  invalidateScopeSnapshot(scopeKey);
  scheduleNextBackoffTimer();
  return entry;
}

export function settleReconnectOutboxEntry(commandId: string): boolean {
  if (!commandId) return false;
  const entry = entriesByCommandId.get(commandId);
  if (!entry) return false;
  entriesByCommandId.delete(commandId);
  callbacksByCommandId.delete(commandId);
  const ids = commandIdsByScope.get(entry.scopeKey);
  if (ids) {
    const idx = ids.indexOf(commandId);
    if (idx >= 0) ids.splice(idx, 1);
    if (ids.length === 0) commandIdsByScope.delete(entry.scopeKey);
  }
  invalidateScopeSnapshot(entry.scopeKey);
  scheduleNextBackoffTimer();
  return true;
}

export function markReconnectOutboxEntryRetryable(
  commandId: string,
  options?: { delayMs?: number },
): void {
  const entry = entriesByCommandId.get(commandId);
  if (!entry) return;
  const nextAttempts = entry.attempts + 1;
  const delayMs = options?.delayMs ?? backoffDelayForAttempt(entry.attempts);
  entriesByCommandId.set(commandId, {
    ...entry,
    inFlight: false,
    httpAccepted: false,
    attempts: nextAttempts,
    nextRetryAtMs: Date.now() + Math.max(0, delayMs),
  });
  invalidateScopeSnapshot(entry.scopeKey);
  scheduleNextBackoffTimer();
}

export function markReconnectOutboxEntryHttpAccepted(commandId: string): void {
  const entry = entriesByCommandId.get(commandId);
  if (!entry) return;
  entriesByCommandId.set(commandId, {
    ...entry,
    inFlight: false,
    httpAccepted: true,
    lastTransport: 'http',
    lastSentAtMs: Date.now(),
  });
  invalidateScopeSnapshot(entry.scopeKey);
  scheduleNextBackoffTimer();
}

function sendViaWs(
  ws: ReconnectOutboxWsClient,
  entry: ReconnectOutboxEntry,
): void {
  const payload = buildPayload(entry);
  if (typeof ws.sendSessionCommandUrgent === 'function') {
    ws.sendSessionCommandUrgent('send', payload);
  } else {
    ws.sendSessionCommand('send', payload);
  }
}

export async function flushReconnectOutboxForScopeKey(
  scopeKey: string,
  options?: ReconnectOutboxFlushOptions,
): Promise<number> {
  if (flushingScopes.has(scopeKey)) return 0;
  const snapshot = scopeSnapshotCache.get(scopeKey);
  if (!snapshot || snapshot.length === 0) return 0;

  flushingScopes.add(scopeKey);
  let dispatchedCount = 0;
  try {
    const orderedIds = [...snapshot].sort((a, b) => a.enqueuedSeq - b.enqueuedSeq).map((e) => e.commandId);
    const now = Date.now();
    const force = options?.force === true;

    for (const commandId of orderedIds) {
      const entry = entriesByCommandId.get(commandId);
      if (!entry) continue;
      if (entry.inFlight) continue;
      if (!force && entry.httpAccepted) continue;
      if (!force && entry.nextRetryAtMs > now + 10) break;

      const candidateWs = options?.ws !== undefined ? options.ws : registeredWsByScope.get(scopeKey);
      const wsMatches = Boolean(
        candidateWs
        && candidateWs.connected !== false
        && doesWsMatchTarget(candidateWs, entry.serverId, entry.externalRelayOrigin),
      );
      const entryCallbacks = callbacksByCommandId.get(commandId);

      // 1. Connected WebSocket path: write frames strictly in FIFO order immediately.
      if (wsMatches && candidateWs) {
        entriesByCommandId.set(commandId, {
          ...entry,
          inFlight: true,
          lastTransport: 'ws',
          lastSentAtMs: Date.now(),
        });
        try {
          sendViaWs(candidateWs, entry);
          const currentAfterWs = entriesByCommandId.get(commandId);
          if (currentAfterWs) {
            entriesByCommandId.set(commandId, {
              ...currentAfterWs,
              inFlight: false,
              httpAccepted: false,
              attempts: currentAfterWs.attempts + 1,
              nextRetryAtMs: Date.now() + backoffDelayForAttempt(currentAfterWs.attempts),
            });
          }
          invalidateScopeSnapshot(scopeKey);
          dispatchedCount += 1;
          entryCallbacks?.onDispatched?.(commandId, 'ws');
          options?.onDispatched?.(commandId, 'ws', scopeKey);
          continue;
        } catch (err) {
          if (isTerminalSessionSendError(err)) {
            settleReconnectOutboxEntry(commandId);
            entryCallbacks?.onTerminalError?.(commandId, err);
            options?.onTerminalError?.(commandId, err, scopeKey);
            continue;
          }
          // Transient WS error — fall through to HTTP fallback below if allowed.
          const current = entriesByCommandId.get(commandId);
          if (current) {
            entriesByCommandId.set(commandId, { ...current, inFlight: false });
          }
        }
      }

      // 2. Disconnected / reconnecting HTTP fallback: attempt ONLY the FIFO head
      //    so later messages never overtake an undelivered earlier message.
      if (options?.wsOnly || !entry.serverId || isBrowserOffline()) {
        const current = entriesByCommandId.get(commandId);
        if (current) {
          entriesByCommandId.set(commandId, {
            ...current,
            inFlight: false,
            nextRetryAtMs: Date.now() + backoffDelayForAttempt(current.attempts),
          });
          invalidateScopeSnapshot(scopeKey);
        }
        break;
      }

      entriesByCommandId.set(commandId, {
        ...entry,
        inFlight: true,
        lastTransport: 'http',
        lastSentAtMs: Date.now(),
      });
      invalidateScopeSnapshot(scopeKey);
      try {
        await sendSessionViaHttpOptionalScope(
          entry.serverId,
          buildPayload(entry),
          entry.externalRelayOrigin ? undefined : entry.accountUserId,
          entry.externalRelayOrigin,
        );
        if (entriesByCommandId.has(commandId)) {
          markReconnectOutboxEntryHttpAccepted(commandId);
        }
        dispatchedCount += 1;
        entryCallbacks?.onDispatched?.(commandId, 'http');
        options?.onDispatched?.(commandId, 'http', scopeKey);
        entryCallbacks?.onHttpSuccess?.(commandId);
        options?.onHttpSuccess?.(commandId, scopeKey);
      } catch (httpErr) {
        if (isTerminalSessionSendError(httpErr)) {
          settleReconnectOutboxEntry(commandId);
          entryCallbacks?.onTerminalError?.(commandId, httpErr);
          options?.onTerminalError?.(commandId, httpErr, scopeKey);
          continue;
        }
        if (entriesByCommandId.has(commandId)) {
          markReconnectOutboxEntryRetryable(commandId);
        }
        // Preserve FIFO ordering across disconnect: stop advancing behind a failed head.
        break;
      }
    }
  } finally {
    flushingScopes.delete(scopeKey);
    scheduleNextBackoffTimer();
  }
  return dispatchedCount;
}

export async function flushReconnectOutboxForScope(
  scope: ReconnectSendScope,
  options?: ReconnectOutboxFlushOptions,
): Promise<number> {
  return flushReconnectOutboxForScopeKey(makeReconnectSendScopeKey(scope), options);
}

/**
 * Flush ALL pending outbox scopes matching a server/relay/account target
 * (including sessions the user navigated away from while offline).
 */
export async function flushReconnectOutboxForTarget(
  target: Omit<ReconnectSendScope, 'sessionName'>,
  options?: ReconnectOutboxFlushOptions,
): Promise<number> {
  const normalizedTarget = makeTargetPrefix(target);
  const matchingScopeKeys = new Set<string>();
  for (const entry of entriesByCommandId.values()) {
    if (matchesTarget(entry, normalizedTarget)) {
      matchingScopeKeys.add(entry.scopeKey);
    }
  }
  let total = 0;
  for (const scopeKey of matchingScopeKeys) {
    total += await flushReconnectOutboxForScopeKey(scopeKey, options);
  }
  return total;
}

export function wakeReconnectOutboxEntriesForScope(scope: ReconnectSendScope, delayMs = 0): void {
  const scopeKey = makeReconnectSendScopeKey(scope);
  const ids = commandIdsByScope.get(scopeKey);
  if (!ids || ids.length === 0) return;
  const targetAt = Date.now() + Math.max(0, delayMs);
  let changed = false;
  for (const id of ids) {
    const entry = entriesByCommandId.get(id);
    if (!entry || entry.inFlight || entry.httpAccepted) continue;
    if (!Number.isFinite(entry.nextRetryAtMs) || entry.nextRetryAtMs > targetAt) {
      entriesByCommandId.set(id, { ...entry, nextRetryAtMs: targetAt });
      changed = true;
    }
  }
  if (changed) {
    invalidateScopeSnapshot(scopeKey);
    scheduleNextBackoffTimer();
  }
}

/** Test-only helper to clear global module state between isolated test cases. */
export function resetReconnectOutboxForTests(): void {
  clearBackoffTimer();
  entriesByCommandId.clear();
  commandIdsByScope.clear();
  callbacksByCommandId.clear();
  scopeSnapshotCache.clear();
  scopeListeners.clear();
  registeredWsByScope.clear();
  flushingScopes.clear();
  nextEnqueuedSeq = 1;
  detachOnlineListenerIfIdle();
}
