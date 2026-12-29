/**
 * Helpers for unified sub-session Pin (`transportConfig.pinned === true`).
 *
 * Extracted from `web/src/app.tsx` and `web/src/hooks/useSubSessions.ts` to obey
 * the mega-file shrink-only rule.
 * - Uses field-level atomic `{ pinned }` PATCH updates on HTTP so concurrent
 *   sibling keys (`uiLocale`, supervision snapshot, etc.) are never clobbered.
 * - Distinguishes `confirmed: true` (server returned authoritative committed
 *   config/version matching requested `pinned`) from an old server bare `{ ok: true }`.
 * - For incognito updates, checks `sendChecked` (catches CLOSING sockets) and
 *   awaits the matching `pinOpId` echo from the server (no fake success).
 * - Preserves `incognito` even when the target row is not loaded locally.
 */
import { DAEMON_COMMAND_TYPES } from '@shared/daemon-command-types.js';
import { SUBSESSION_NAME_PREFIX } from '@shared/task-pair.js';
import { isSubSessionPinned, patchTransportConfigPinned } from '@shared/subsession-pin.js';
import { normalizeTransportConfigVersion } from '@shared/supervision-config.js';
import { patchSubSession } from './api.js';
import { relayApiFetch } from './multi-relay.js';
import type { WsClient } from './ws-client.js';

export interface SubSessionPinCandidate {
  id: string;
  sessionName: string;
  state?: string;
  incognito?: boolean;
  sessionInstanceId?: string | null;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number | null;
  updatedAt?: number;
}

function indexSubSessionsByIdentity(subSessions: readonly SubSessionPinCandidate[]): {
  byId: Map<string, SubSessionPinCandidate>;
  bySessionName: Map<string, SubSessionPinCandidate>;
} {
  const byId = new Map<string, SubSessionPinCandidate>();
  const bySessionName = new Map<string, SubSessionPinCandidate>();
  for (const sub of subSessions) {
    if (sub.id) byId.set(sub.id, sub);
    if (sub.sessionName && !bySessionName.has(sub.sessionName)) bySessionName.set(sub.sessionName, sub);
  }
  return { byId, bySessionName };
}

function resolveLegacyPinOwnerKey(
  rawKey: string,
  byId: ReadonlyMap<string, SubSessionPinCandidate>,
  bySessionName: ReadonlyMap<string, SubSessionPinCandidate>,
): string {
  // Exact canonical `id` match always beats `sessionName` match so a row with
  // `id: 'deck_sub_abc'` never gets claimed by `{ id: 'abc', sessionName: 'deck_sub_abc' }`.
  const match = byId.get(rawKey) ?? bySessionName.get(rawKey);
  return match ? match.id : rawKey;
}

/**
 * Resolve every legacy `subsession_pinned` key to its owning canonical sub-session `id`
 * (exact `id` match wins over `sessionName`; unloaded keys are kept verbatim).
 */
export function resolveLegacyPinOwnerIds(
  subSessions: readonly SubSessionPinCandidate[],
  legacyPinnedIds: readonly string[],
): Set<string> {
  const result = new Set<string>();
  if (legacyPinnedIds.length === 0) return result;
  const { byId, bySessionName } = indexSubSessionsByIdentity(subSessions);
  for (const rawKey of legacyPinnedIds) {
    if (!rawKey) continue;
    result.add(resolveLegacyPinOwnerKey(rawKey, byId, bySessionName));
  }
  return result;
}

/**
 * Compute the effective set of canonical pinned sub-session `id`s.
 * Authoritative `transportConfig.pinned === true` rows contribute ONLY their own
 * `sub.id` (never `sub.sessionName`), and legacy preference keys are resolved to
 * their single owning canonical `id` with exact-`id` precedence.
 */
export function computeEffectivePinnedSubSessionIds(
  subSessions: readonly SubSessionPinCandidate[],
  legacyPinnedIds: readonly string[],
  options?: { useAuthoritativeTransportConfig?: boolean },
): Set<string> {
  const result = resolveLegacyPinOwnerIds(subSessions, legacyPinnedIds);
  if (options?.useAuthoritativeTransportConfig === false) {
    return result;
  }
  for (const sub of subSessions) {
    if (isSubSessionPinned(sub) && sub.id) {
      result.add(sub.id);
    }
  }
  return result;
}

/**
 * Remove a sub-session's identifiers from the legacy `subsession_pinned` preference array.
 * - When `subSessions` is provided, removes ONLY entries whose resolved owner equals `id`
 *   (exact `id` precedence), so unpinning `{ id: 'abc', sessionName: 'deck_sub_abc' }`
 *   never removes an unrelated row `{ id: 'deck_sub_abc' }`.
 * - Otherwise, when explicit `sessionName` is provided, removes ONLY exact `(id, sessionName)`.
 * - Falls back to deriving the single alias only when `sessionName` is omitted.
 */
export function removeSubSessionPinFromLegacy(
  prev: readonly string[],
  id: string,
  sessionName?: string,
  subSessions?: readonly SubSessionPinCandidate[],
): string[] {
  if (prev.length === 0) return prev as string[];
  if (subSessions && subSessions.length > 0 && id) {
    const { byId, bySessionName } = indexSubSessionsByIdentity(subSessions);
    // Include the explicit event identity even when that row is not loaded yet,
    // while keeping already-loaded rows' exact `id` / `sessionName` ownership intact.
    if (!byId.has(id)) {
      byId.set(id, { id, sessionName: sessionName ?? '' });
    }
    if (sessionName && !bySessionName.has(sessionName)) {
      bySessionName.set(sessionName, { id, sessionName });
    }
    const next = prev.filter((entry) => resolveLegacyPinOwnerKey(entry, byId, bySessionName) !== id);
    return next.length === prev.length ? (prev as string[]) : next;
  }
  const drop = new Set<string>();
  if (id) drop.add(id);
  if (sessionName) {
    drop.add(sessionName);
  } else if (id) {
    if (id.startsWith(SUBSESSION_NAME_PREFIX)) {
      const bare = id.slice(SUBSESSION_NAME_PREFIX.length);
      if (bare) drop.add(bare);
    } else {
      drop.add(`${SUBSESSION_NAME_PREFIX}${id}`);
    }
  }
  const next = prev.filter((entry) => !drop.has(entry));
  return next.length === prev.length ? (prev as string[]) : next;
}

/**
 * Find loaded non-incognito sub-sessions that are already confirmed pinned in
 * `transportConfig` while still carrying stale entries in `subsession_pinned`.
 * Excludes any session IDs with in-flight optimistic mutations (`excludeIds`).
 */
export function findAlreadyPinnedLegacySubSessions<T extends SubSessionPinCandidate>(
  subSessions: readonly T[],
  legacyPinnedIds: readonly string[],
  excludeIds?: ReadonlySet<string>,
): T[] {
  if (legacyPinnedIds.length === 0 || subSessions.length === 0) return [];
  const legacyOwners = resolveLegacyPinOwnerIds(subSessions, legacyPinnedIds);
  return subSessions.filter((sub) => (
    !sub.incognito
    && !excludeIds?.has(sub.id)
    && isSubSessionPinned(sub)
    && legacyOwners.has(sub.id)
  ));
}

/**
 * Find loaded non-incognito active sub-sessions that are pinned in the legacy
 * `subsession_pinned` preference array but do not yet have `transportConfig.pinned === true`.
 */
export function findLegacySubSessionsToMigrate<T extends SubSessionPinCandidate>(
  subSessions: readonly T[],
  legacyPinnedIds: readonly string[],
  alreadyAttempted?: ReadonlySet<string>,
): T[] {
  if (legacyPinnedIds.length === 0 || subSessions.length === 0) return [];
  const legacyOwners = resolveLegacyPinOwnerIds(subSessions, legacyPinnedIds);
  const out: T[] = [];
  for (const sub of subSessions) {
    if (sub.incognito) continue;
    if (sub.state === 'stopped' || sub.state === 'stopping') continue;
    if (alreadyAttempted?.has(sub.id)) continue;
    if (isSubSessionPinned(sub)) continue;
    if (legacyOwners.has(sub.id)) {
      out.push(sub);
    }
  }
  return out;
}

export interface SubSessionPinWireUpdate {
  id: string;
  sessionName: string;
  pinned: boolean;
  incognito: boolean;
  pinOpId?: string;
  ok?: boolean;
  applied?: boolean;
  error?: string;
  transportConfig?: Record<string, unknown> | null;
}

export function applySubSessionPinWireUpdate<T extends SubSessionPinCandidate>(
  prev: readonly T[],
  msg: Record<string, unknown>,
  mergeConfig: (
    existing: Pick<T, 'transportConfig' | 'transportConfigVersion'>,
    incoming: { transportConfig?: Record<string, unknown> | null; transportConfigVersion?: unknown; configVersion?: unknown },
  ) => { transportConfig?: Record<string, unknown> | null; transportConfigVersion?: number },
): { next: T[]; update: SubSessionPinWireUpdate | null; committedId?: string } {
  const rawSession = typeof msg.sessionName === 'string' ? msg.sessionName : '';
  const targetId = typeof msg.id === 'string' && msg.id
    ? msg.id
    : (rawSession.startsWith(SUBSESSION_NAME_PREFIX) ? rawSession.slice(SUBSESSION_NAME_PREFIX.length) : '');
  if (!targetId) return { next: prev as T[], update: null };
  const sessionName = rawSession || `${SUBSESSION_NAME_PREFIX}${targetId}`;
  const pinned = typeof msg.pinned === 'boolean' ? msg.pinned : isSubSessionPinned(msg);
  const pinOpId = typeof msg.pinOpId === 'string' && msg.pinOpId ? msg.pinOpId : undefined;
  const ok = typeof msg.ok === 'boolean' ? msg.ok : undefined;
  const applied = typeof msg.applied === 'boolean' ? msg.applied : undefined;
  const error = typeof msg.error === 'string' && msg.error ? msg.error : undefined;
  const isUnappliedFailure = applied === false || (ok === false && applied !== true && error !== 'pin_state_mismatch');
  const findIdx = () => {
    const exactBoth = prev.findIndex((s) => s.id === targetId && s.sessionName === sessionName);
    if (exactBoth >= 0) return exactBoth;
    const exactId = prev.findIndex((s) => s.id === targetId);
    if (exactId >= 0) return exactId;
    return prev.findIndex((s) => s.sessionName === sessionName);
  };
  const idx = findIdx();
  const existing = idx >= 0 ? prev[idx] : undefined;
  const incognito = msg.incognito === true || Boolean(existing?.incognito);
  const incomingConfig = !isUnappliedFailure && msg.transportConfig !== undefined
    ? (msg.transportConfig as Record<string, unknown> | null)
    : undefined;
  const update: SubSessionPinWireUpdate = {
    id: targetId,
    sessionName,
    pinned,
    incognito,
    ...(pinOpId ? { pinOpId } : {}),
    ...(ok !== undefined ? { ok } : {}),
    ...(applied !== undefined ? { applied } : {}),
    ...(error ? { error } : {}),
    ...(incomingConfig !== undefined ? { transportConfig: incomingConfig } : {}),
  };
  // Unapplied failures (timeout, disconnect, offline, daemon rejection) only settle the
  // matching waiter — they must never overwrite live committed state on any tab.
  if (isUnappliedFailure || idx === -1 || !existing) return { next: prev as T[], update };
  const resolvedConfig = incomingConfig !== undefined
    ? incomingConfig
    : (patchTransportConfigPinned(existing.transportConfig, pinned) ?? null);
  const merged = incognito
    ? { transportConfig: resolvedConfig }
    : mergeConfig(existing, {
        transportConfig: resolvedConfig,
        transportConfigVersion: msg.transportConfigVersion,
        configVersion: msg.configVersion,
      });
  const next = prev.slice();
  next[idx] = { ...existing, ...merged, updatedAt: Date.now() };
  // Only incognito (versionless) commits bump pinOpSeqRef; DB-backed rows rely on
  // transportConfigVersion checks so duplicate/stale WS echoes never suppress rollback.
  return { next, update, ...(incognito ? { committedId: existing.id } : {}) };
}

/**
 * Safely roll back ONLY the `pinned` field if no newer operation or newer
 * committed `transportConfigVersion` has superseded the failed attempt.
 */
export function rollbackSubSessionPinOnly<T extends SubSessionPinCandidate>(
  prev: readonly T[],
  params: {
    subId: string;
    expectedInstanceId?: string | null;
    opSeq: number;
    latestOpSeq: number | undefined;
    baseVersion: number | undefined;
    prevPinned: boolean;
  },
): T[] {
  if (params.latestOpSeq !== params.opSeq) return prev as T[];
  const idx = prev.findIndex((s) => s.id === params.subId);
  if (idx === -1) return prev as T[];
  const existing = prev[idx]!;
  if (params.expectedInstanceId && existing.sessionInstanceId && existing.sessionInstanceId !== params.expectedInstanceId) {
    return prev as T[];
  }
  const currentVersion = normalizeTransportConfigVersion(existing.transportConfigVersion);
  if (currentVersion !== undefined && (params.baseVersion === undefined || currentVersion > params.baseVersion)) {
    return prev as T[];
  }
  const reverted = patchTransportConfigPinned(existing.transportConfig, params.prevPinned) ?? null;
  const next = prev.slice();
  next[idx] = { ...existing, transportConfig: reverted };
  return next;
}

export interface PersistSubSessionPinResult {
  ok: boolean;
  /** True only when the server returned an authoritative committed state matching the request. */
  confirmed: boolean;
  error?: string;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number;
}

let incognitoPinOpCounter = 0;

function nextIncognitoPinOpId(): string {
  incognitoPinOpCounter += 1;
  const nonce = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : Math.random().toString(36).slice(2);
  return `pin_inc_${Date.now()}_${incognitoPinOpCounter}_${nonce}`;
}

export interface IncognitoPinAckResult {
  ok: boolean;
  error?: string;
  pinned?: boolean;
  transportConfig?: Record<string, unknown> | null;
}

export interface IncognitoPinAckWaiter {
  subId: string;
  sessionName: string;
  expectedPinned: boolean;
  resolve: (res: IncognitoPinAckResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type IncognitoPinAckWaiterMap = Map<string, IncognitoPinAckWaiter>;

export function createIncognitoPinAckWaiter(
  pendingAcks: IncognitoPinAckWaiterMap,
  meta: { subId: string; sessionName: string; expectedPinned: boolean },
  timeoutMs = 5000,
): (pinOpId: string) => Promise<IncognitoPinAckResult> {
  return (pinOpId: string) => new Promise<IncognitoPinAckResult>((resolve) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(pinOpId);
      resolve({ ok: false, error: 'pin_ack_timeout' });
    }, timeoutMs);
    pendingAcks.set(pinOpId, {
      subId: meta.subId,
      sessionName: meta.sessionName,
      expectedPinned: meta.expectedPinned,
      resolve,
      timer,
    });
  });
}

export function resolveIncognitoPinAck(
  pendingAcks: IncognitoPinAckWaiterMap,
  update: SubSessionPinWireUpdate | null,
): void {
  if (!update?.pinOpId) return;
  const waiter = pendingAcks.get(update.pinOpId);
  if (!waiter) return;
  // Require matching session identity so another session's frame cannot consume this waiter.
  if (update.id !== waiter.subId || update.sessionName !== waiter.sessionName) return;
  clearTimeout(waiter.timer);
  pendingAcks.delete(update.pinOpId);
  const matched = update.ok !== false && update.pinned === waiter.expectedPinned;
  waiter.resolve({
    ok: matched,
    ...(matched ? {} : { error: update.error || (update.ok !== false ? 'pin_state_mismatch' : 'pin_ack_failed') }),
    pinned: update.pinned,
    ...(update.transportConfig !== undefined ? { transportConfig: update.transportConfig } : {}),
  });
}

export async function persistSubSessionPinChange(params: {
  serverId: string;
  sub: SubSessionPinCandidate;
  pinned: boolean;
  relayOrigin: string | null;
  ws: (WsClient & { sendChecked?: (msg: object) => boolean }) | null;
  waitForIncognitoAck?: (pinOpId: string) => Promise<IncognitoPinAckResult>;
}): Promise<PersistSubSessionPinResult> {
  const { serverId, sub, pinned, relayOrigin, ws, waitForIncognitoAck } = params;
  if (sub.incognito) {
    const targetWs = ws && (!ws.targetsServer || ws.targetsServer(serverId)) ? ws : null;
    if (!targetWs || targetWs.connected === false) return { ok: false, confirmed: false, error: 'ws_unavailable' };
    const pinOpId = nextIncognitoPinOpId();
    const ackPromise = waitForIncognitoAck?.(pinOpId);
    const frame = {
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      id: sub.id,
      sessionName: sub.sessionName,
      pinned,
      pinOpId,
      transportConfig: patchTransportConfigPinned(sub.transportConfig, pinned) ?? null,
    };
    let sent = false;
    try {
      sent = typeof targetWs.sendChecked === 'function'
        ? targetWs.sendChecked(frame)
        : (targetWs.send(frame), true);
    } catch (err) {
      return { ok: false, confirmed: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!sent) return { ok: false, confirmed: false, error: 'ws_unavailable' };
    if (!ackPromise) return { ok: true, confirmed: true };
    const ack = await ackPromise;
    const matched = ack.ok && (ack.pinned === undefined || ack.pinned === pinned);
    return matched
      ? {
          ok: true,
          confirmed: true,
          ...(ack.transportConfig !== undefined ? { transportConfig: ack.transportConfig } : {}),
        }
      : {
          ok: false,
          confirmed: false,
          error: ack.error || (ack.ok ? 'pin_state_mismatch' : 'pin_ack_failed'),
          ...(ack.transportConfig !== undefined ? { transportConfig: ack.transportConfig } : {}),
        };
  }
  try {
    const res = relayOrigin
      ? await relayApiFetch<{
          ok?: boolean;
          error?: string;
          transportConfig?: Record<string, unknown> | null;
          transportConfigVersion?: number;
        }>(
          relayOrigin,
          `/api/server/${encodeURIComponent(serverId)}/sub-sessions/${encodeURIComponent(sub.id)}`,
          { method: 'PATCH', body: JSON.stringify({ pinned }) },
        )
      : await patchSubSession(serverId, sub.id, { pinned });
    if (res && res.ok === false) return { ok: false, confirmed: false, error: res.error || 'pin_update_failed' };
    const hasAuthoritativeConfig = res !== undefined && res !== null && Object.prototype.hasOwnProperty.call(res, 'transportConfig');
    const confirmed = hasAuthoritativeConfig
      && isSubSessionPinned({ transportConfig: res.transportConfig ?? null }) === pinned
      && typeof res.transportConfigVersion === 'number';
    return {
      ok: true,
      confirmed,
      ...(hasAuthoritativeConfig ? { transportConfig: res.transportConfig } : {}),
      ...(typeof res?.transportConfigVersion === 'number' ? { transportConfigVersion: res.transportConfigVersion } : {}),
    };
  } catch (err) {
    return { ok: false, confirmed: false, error: err instanceof Error ? err.message : String(err) };
  }
}
