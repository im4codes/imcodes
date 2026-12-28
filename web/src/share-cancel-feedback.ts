import { ACK_FAILURE_ACK_TIMEOUT, ACK_FAILURE_DAEMON_ERROR, ACK_FAILURE_DAEMON_OFFLINE } from '@shared/ack-protocol.js';
import { SHARE_DENIAL_REASONS } from '@shared/tab-sharing.js';

/**
 * A shared participant's Stop can be refused (rate limit, the turn changed,
 * access ended...). The refusal arrives as `command.failed` on the websocket or
 * as an HTTP error body; either way the participant must be told, never left
 * with a Stop that silently did nothing. Components register the commandId of
 * each cancel they send; the app turns a refusal of a registered id into a toast.
 */
export const SHARE_CANCEL_FAILED_EVENT = 'deck:share-cancel-failed';
const MAX_TRACKED_CANCELS = 64;
const trackedCancelIds = new Set<string>();
const trackedCancelScopes = new Map<string, ShareCancelCommandScope>();
let activeContextGetter: (() => ShareCancelCommandScope | null) | null = null;

export interface ShareCancelCommandScope {
  session?: string;
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  shareTargetKey?: string | null;
}

export function setShareCancelActiveContextGetter(
  getter: (() => ShareCancelCommandScope | null) | null,
): () => void {
  activeContextGetter = getter;
  return () => {
    if (activeContextGetter === getter) activeContextGetter = null;
  };
}

export interface ShareCancelFailure extends ShareCancelCommandScope {
  reason: string | null;
  /** The turn the server knows is running, when it refused because the turn changed. */
  activeDispatchId?: string | null;
  commandId?: string;
}

function normalizeCancelRelay(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function trackShareCancelCommand(commandId: string, scope?: ShareCancelCommandScope): void {
  trackedCancelIds.add(commandId);
  const ctx = activeContextGetter?.() ?? null;
  const merged: ShareCancelCommandScope = {
    ...(ctx ?? {}),
    ...(scope ?? {}),
  };
  if (
    merged.session !== undefined
    || merged.serverId !== undefined
    || merged.externalRelayOrigin !== undefined
    || merged.accountUserId !== undefined
    || merged.shareTargetKey !== undefined
  ) {
    trackedCancelScopes.set(commandId, {
      ...(merged.session !== undefined ? { session: merged.session } : {}),
      ...(merged.serverId !== undefined ? { serverId: merged.serverId } : {}),
      ...(merged.externalRelayOrigin !== undefined ? { externalRelayOrigin: normalizeCancelRelay(merged.externalRelayOrigin) } : {}),
      ...(merged.accountUserId !== undefined ? { accountUserId: merged.accountUserId } : {}),
      ...(merged.shareTargetKey !== undefined ? { shareTargetKey: merged.shareTargetKey } : {}),
    });
  }
  while (trackedCancelIds.size > MAX_TRACKED_CANCELS) {
    const oldest = trackedCancelIds.values().next().value;
    if (oldest === undefined) break;
    trackedCancelIds.delete(oldest);
    trackedCancelScopes.delete(oldest);
  }
}

/** True once per registered cancel id. */
export function takeTrackedShareCancel(commandId: string): boolean {
  trackedCancelScopes.delete(commandId);
  return trackedCancelIds.delete(commandId);
}

/** Consume and return a tracked cancel's saved scope once, if present. */
export function takeTrackedShareCancelScope(commandId: string): { found: boolean; scope?: ShareCancelCommandScope } {
  const found = trackedCancelIds.delete(commandId);
  const scope = trackedCancelScopes.get(commandId);
  trackedCancelScopes.delete(commandId);
  return scope ? { found, scope } : { found };
}

/** Fail-closed target scope check for share cancel failure feedback. */
export function doesShareCancelFailureMatchScope(
  failure: ShareCancelFailure,
  current: {
    serverId: string | null;
    externalRelayOrigin: string | null;
    accountUserId: string | null;
    shareTargetKey: string | null;
    session?: string | null;
  },
): boolean {
  if (!failure.serverId || failure.serverId !== current.serverId) return false;
  if (failure.externalRelayOrigin === undefined) return false;
  if (normalizeCancelRelay(failure.externalRelayOrigin) !== normalizeCancelRelay(current.externalRelayOrigin)) return false;
  if (failure.accountUserId === undefined) return false;
  if ((failure.accountUserId ?? null) !== (current.accountUserId ?? null)) return false;
  if (failure.shareTargetKey === undefined) return false;
  if ((failure.shareTargetKey ?? null) !== (current.shareTargetKey ?? null)) return false;
  if (current.session !== undefined && failure.session && failure.session !== current.session) return false;
  return true;
}

export function getShareCancelActiveContext(): ShareCancelCommandScope | null {
  return activeContextGetter?.() ?? null;
}

export function notifyShareCancelFailure(failure: ShareCancelFailure): void {
  if (typeof window === 'undefined') return;
  let enriched: ShareCancelFailure = failure;
  if (failure.commandId) {
    const saved = trackedCancelScopes.get(failure.commandId);
    trackedCancelScopes.delete(failure.commandId);
    if (saved) {
      if (saved.serverId && failure.serverId && saved.serverId !== failure.serverId) return;
      if (
        saved.externalRelayOrigin !== undefined
        && failure.externalRelayOrigin !== undefined
        && normalizeCancelRelay(saved.externalRelayOrigin) !== normalizeCancelRelay(failure.externalRelayOrigin)
      ) {
        return;
      }
      if (
        saved.accountUserId !== undefined
        && failure.accountUserId !== undefined
        && (saved.accountUserId ?? null) !== (failure.accountUserId ?? null)
      ) {
        return;
      }
      if (
        saved.shareTargetKey !== undefined
        && failure.shareTargetKey !== undefined
        && (saved.shareTargetKey ?? null) !== (failure.shareTargetKey ?? null)
      ) {
        return;
      }
      enriched = {
        ...saved,
        ...failure,
        serverId: failure.serverId ?? saved.serverId,
        externalRelayOrigin: failure.externalRelayOrigin !== undefined ? failure.externalRelayOrigin : saved.externalRelayOrigin,
        accountUserId: failure.accountUserId !== undefined ? failure.accountUserId : saved.accountUserId,
        shareTargetKey: failure.shareTargetKey !== undefined ? failure.shareTargetKey : saved.shareTargetKey,
      };
    }
  }
  const activeCtx = activeContextGetter?.() ?? null;
  if (activeCtx) {
    const matchesActive = doesShareCancelFailureMatchScope(enriched, {
      serverId: activeCtx.serverId ?? null,
      externalRelayOrigin: activeCtx.externalRelayOrigin ?? null,
      accountUserId: activeCtx.accountUserId ?? null,
      shareTargetKey: activeCtx.shareTargetKey ?? null,
    });
    if (!matchesActive) return;
  }
  window.dispatchEvent(new CustomEvent<ShareCancelFailure>(SHARE_CANCEL_FAILED_EVENT, { detail: enriched }));
}

const KNOWN_REASONS: ReadonlySet<string> = new Set<string>([
  ...SHARE_DENIAL_REASONS, ACK_FAILURE_ACK_TIMEOUT, ACK_FAILURE_DAEMON_ERROR, ACK_FAILURE_DAEMON_OFFLINE,
]);

/** i18n key (under `share.cancel_failed.reason`) for a refusal; an unknown reason reads as the generic one. */
export function shareCancelFailureReasonKey(reason: string | null | undefined): string {
  if (!reason || !KNOWN_REASONS.has(reason)) return 'generic';
  switch (reason) {
    case 'share-rate-limited': return 'rate_limited';
    case 'share-dispatch-changed': return 'dispatch_changed';
    case 'share-cancel-unsupported': return 'unsupported';
    case 'share-role-denied': return 'role_denied';
    case ACK_FAILURE_DAEMON_OFFLINE: return 'daemon_offline';
    case ACK_FAILURE_ACK_TIMEOUT: return 'ack_timeout';
    case ACK_FAILURE_DAEMON_ERROR: return 'daemon_error';
    case 'share-direct-surface-denied':
    case 'share-target-unavailable': return 'outside_share';
    case 'share-revoked':
    case 'share-expired':
    case 'share-role-changed': return 'access_ended';
    default: return 'generic';
  }
}

/** The refusal an HTTP cancel returned (`{error, reason, activeDispatchId}`), or null for any other failure. */
export function shareCancelFailureFromHttpError(err: unknown): ShareCancelFailure | null {
  const body = (err as { body?: unknown } | null)?.body;
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body) as { reason?: unknown; activeDispatchId?: unknown };
    if (typeof parsed.reason !== 'string') return null;
    return {
      reason: parsed.reason,
      ...(typeof parsed.activeDispatchId === 'string' ? { activeDispatchId: parsed.activeDispatchId } : {}),
    };
  } catch {
    return null;
  }
}
