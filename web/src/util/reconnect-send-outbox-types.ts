import type { SessionSendClient } from '../session-send-transport.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import { normalizeSendScopeRelay } from './send-error-classification.js';

/** Maximum entries dispatched in a single WS flush pass (no eviction — remaining batches follow immediately). */
export const RECONNECT_OUTBOX_FLUSH_BATCH_SIZE = 25;
export const RECONNECT_OUTBOX_BATCH_YIELD_MS = 20;
export const RECONNECT_OUTBOX_BACKOFF_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
/** Finite timeout waiting for an HTTP send promise so a wedged fetch never strands the FIFO head. */
export const RECONNECT_OUTBOX_HTTP_REQUEST_TIMEOUT_MS = 15_000;
/** Finite wait after HTTP 200 before probing backfill & re-entering bounded retry if no daemon ack/echo arrives. */
export const RECONNECT_OUTBOX_CONFIRM_WAIT_MS = 15_000;
/** Coalesce burst reconnect/online notifications into one FIFO flush pass. */
export const RECONNECT_OUTBOX_FLUSH_COALESCE_MS = 50;

export interface ReconnectSendScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
  sessionName: string;
}

export interface ReconnectSendTarget {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
}

export interface ReconnectOutboxEntry {
  commandId: string;
  entryKey: string;
  scopeKey: string;
  targetKey: string;
  externalRelayOrigin: string | null;
  accountUserId: string | null;
  /** True when caller/WS explicitly pinned the account (including primary `null`), so HTTP never re-resolves dynamically. */
  accountPinned?: boolean;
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
  /** Monotonic per-dispatch generation; ignores stale late HTTP callbacks from prior attempts. */
  attemptGen: number;
  /** Count of times this entry has actually been attempted on WS or HTTP (0 = pure local unsent). */
  dispatchedCount: number;
  /** True once a retry / HTTP fallback / resend attempt was issued after initial send. */
  retryAttempted?: boolean;
  /** True when enqueued offline, after transient failure, or promoted on disconnect (blocks unrelated progress settlement). */
  everOfflineOrFailed?: boolean;
  /** True for a live WS queued send not yet confirmed by daemon; promoted on disconnect so empty reconnect snapshots cannot drop it. */
  awaitingLiveAck?: boolean;
  nextRetryAtMs: number;
  inFlight: boolean;
  /** Timestamp when in-flight HTTP or WS send was started (used for finite timeout recovery). */
  inFlightStartedAtMs?: number;
  lastTransport?: 'ws' | 'http';
  lastSentAtMs?: number;
  /** HTTP returned 200; waiting finite `confirmWaitMs` for daemon ack/echo before backfill + retry. */
  httpAccepted?: boolean;
  /** True while mounted `useTimeline` owns live silence/retry timers (parked until reconnect/online/unmount/failure). */
  parkedByTimeline?: boolean;
}

export type ReconnectOutboxSettledOutcome =
  | 'accepted'
  | 'echo'
  | 'duplicate_retried'
  | { terminalError: string };

export type BackgroundOutcomeEvent =
  | { kind: 'accepted'; relay: string | null; account: string | null; serverId: string | null; sessionName: string; commandId: string }
  | { kind: 'echo'; relay: string | null; account: string | null; serverId: string | null; sessionName: string; commandId: string }
  | { kind: 'terminal'; relay: string | null; account: string | null; serverId: string | null; sessionName: string; commandId: string; error: string };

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
  parkedByTimeline?: boolean;
  awaitingLiveAck?: boolean;
  everOfflineOrFailed?: boolean;
  lastTransport?: 'ws' | 'http';
  httpAccepted?: boolean;
  ws?: ReconnectOutboxWsClient | null;
  onTerminalError?: (commandId: string, err: unknown) => void;
  onHttpSuccess?: (commandId: string) => void;
  onDispatched?: (commandId: string, transport: 'ws' | 'http') => void;
  onRequestBackfill?: () => void;
}

export interface ReconnectOutboxWsClient extends SessionSendClient {
  connected?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onMessage?: (handler: (msg: any) => void) => () => void;
}

export interface ReconnectOutboxFlushOptions {
  /** Force immediate retry of unacked entries (including `httpAccepted` / parked) on reconnect or browser online. */
  force?: boolean;
  /** Skip HTTP fallback when waiting specifically for WS. */
  wsOnly?: boolean;
  /** Prefer HTTP fallback for this dispatch pass (e.g. half-open WS silence or exhausted WS retries), strictly respecting FIFO & inFlight. */
  preferHttp?: boolean;
  /** Keep ONLY this commandId under caller-owned finite follow-up timer (still bounded by `RECONNECT_OUTBOX_CONFIRM_WAIT_MS`, never `Infinity` and never affecting siblings). */
  keepParkedCommandId?: string;
  /** Optional explicit WS override; otherwise uses the registered target WS. */
  ws?: ReconnectOutboxWsClient | null;
}

export interface SerializedOptimisticOriginScope {
  externalRelayOrigin: string | null;
  accountUserId: string | null;
  serverId: string | null;
  sessionName: string;
}

export function serializeCanonicalOriginScope(
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): SerializedOptimisticOriginScope {
  const c = resolveCanonicalScope(scope, ws);
  return {
    externalRelayOrigin: c.relay,
    accountUserId: c.account,
    serverId: c.server,
    sessionName: c.sessionName,
  };
}

export function readOptimisticOriginScope(
  payload: Record<string, unknown> | undefined | null,
): SerializedOptimisticOriginScope | null {
  const raw = payload?._originScope;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sessionName !== 'string') return null;
  return {
    externalRelayOrigin: typeof obj.externalRelayOrigin === 'string' ? obj.externalRelayOrigin : null,
    accountUserId: typeof obj.accountUserId === 'string' ? obj.accountUserId : null,
    serverId: typeof obj.serverId === 'string' ? obj.serverId : null,
    sessionName: obj.sessionName,
  };
}

export function doesOriginScopeMatch(
  origin: SerializedOptimisticOriginScope | null,
  currentScope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): boolean {
  if (!origin) return true;
  const a = resolveCanonicalScope(origin, null);
  const b = resolveCanonicalScope(currentScope, ws);
  return a.scopeKey === b.scopeKey;
}

export interface OutboxCallbacks {
  onTerminalError?: (commandId: string, err: unknown) => void;
  onHttpSuccess?: (commandId: string) => void;
  onDispatched?: (commandId: string, transport: 'ws' | 'http') => void;
  onRequestBackfill?: () => void;
}

export interface ResolvedCanonicalScope {
  relay: string | null;
  account: string | null;
  accountPinned: boolean;
  server: string | null;
  sessionName: string;
  targetKey: string;
  scopeKey: string;
}

/**
 * Resolve the stable account scope for a WebSocket client, respecting explicit
 * account overrides (`getExplicitAccountUserId`) AND implicit server-to-account
 * mappings (`getAccountUserId`) so two implicit sockets on the same server for
 * different companion accounts can never share an outbox scope.
 */
export function resolveWsAccountUserId(
  ws: ReconnectOutboxWsClient | null | undefined,
): string | null | undefined {
  if (!ws) return undefined;
  if (typeof ws.getExplicitAccountUserId === 'function') {
    const explicit = ws.getExplicitAccountUserId();
    if (explicit !== undefined) return explicit?.trim() || null;
  }
  if (typeof ws.getAccountUserId === 'function') {
    const resolved = ws.getAccountUserId();
    return resolved?.trim() || null;
  }
  return undefined;
}

/**
 * Return `ws` only when it matches `(serverId, externalRelayOrigin)`.
 * Prevents reading `accountUserId` or building reconnect-outbox scopes from a
 * socket belonging to a different server or relay.
 */
export function resolveMatchedReconnectWs<T extends ReconnectOutboxWsClient>(
  ws: T | null | undefined,
  serverId: string | null | undefined,
  externalRelayOrigin?: string | null,
): T | null {
  if (!ws) return null;
  if (!doesWsMatchTarget(ws, serverId, externalRelayOrigin)) return null;
  return ws;
}

/**
 * Resolve `accountUserId` for a reconnect-outbox scope safely:
 * - For an external relay target, always return `null` (never leak primary WS account).
 * - For a primary/local target, only read from `ws` when it matches `(serverId, externalRelayOrigin)`.
 */
export function resolveScopedAccountUserId(
  ws: ReconnectOutboxWsClient | null | undefined,
  serverId: string | null | undefined,
  externalRelayOrigin?: string | null,
): string | null | undefined {
  const explicitRelay = externalRelayOrigin !== undefined
    ? normalizeSendScopeRelay(externalRelayOrigin)
    : undefined;
  const matched = resolveMatchedReconnectWs(ws, serverId, externalRelayOrigin);
  const effectiveRelay = explicitRelay !== undefined
    ? explicitRelay
    : (matched?.getExternalRelayOrigin?.() ? normalizeSendScopeRelay(matched.getExternalRelayOrigin()!) : null);
  if (effectiveRelay) return null;
  return resolveWsAccountUserId(matched);
}

export function resolveCanonicalScope(
  scope: ReconnectSendScope,
  ws?: ReconnectOutboxWsClient | null,
): ResolvedCanonicalScope {
  const explicitRelay = scope.externalRelayOrigin !== undefined
    ? normalizeSendScopeRelay(scope.externalRelayOrigin)
    : undefined;
  const matchedWs = resolveMatchedReconnectWs(ws, scope.serverId, explicitRelay);
  const wsRelay = matchedWs?.getExternalRelayOrigin?.()
    ? normalizeSendScopeRelay(matchedWs.getExternalRelayOrigin()!)
    : null;
  const relay = explicitRelay !== undefined ? explicitRelay : wsRelay;

  let account: string | null = null;
  let accountPinned = false;
  if (!relay) {
    if (scope.accountUserId !== undefined) {
      account = scope.accountUserId?.trim() || null;
      accountPinned = true;
    } else {
      const wsAccount = resolveWsAccountUserId(matchedWs);
      if (wsAccount !== undefined) {
        account = wsAccount;
        accountPinned = true;
      }
    }
  }

  const server = scope.serverId ?? null;
  const targetKey = JSON.stringify([relay ?? '', account ?? '', server ?? '']);
  const scopeKey = JSON.stringify([relay ?? '', account ?? '', server ?? '', scope.sessionName]);
  return { relay, account, accountPinned, server, sessionName: scope.sessionName, targetKey, scopeKey };
}
