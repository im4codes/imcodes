import type { ResetCreditConsumeOutcome, ResetCreditItem } from './reset-credits.js';

/**
 * Antigravity (AGY) Banked Quota Resets ("重置卡").
 *
 * Listing may fall back to `agy --output-format json --print /usage` output when
 * available, while querying Cloud Code directly or claiming a banked reset reads
 * the local AGY OAuth token stored in the OS keyring (`gemini` / `antigravity`).
 * Reading local credentials is strictly gated behind an explicit per-user
 * preference (`AGY_BANKED_RESETS_PREF_KEY`), mirroring Claude weekly quota.
 */

/** Per-user preference key gating AGY OS Keychain/credential reads (user_preferences). */
export const AGY_BANKED_RESETS_PREF_KEY = 'agy_banked_resets_auth';

/** Web ↔ server WS messages for AGY banked quota resets. */
export const AGY_BANKED_RESETS_MSG = {
  LIST: 'agy.banked_resets.list',
  LIST_RESPONSE: 'agy.banked_resets.list_response',
  CONSUME: 'agy.banked_resets.consume',
  CONSUME_RESPONSE: 'agy.banked_resets.consume_response',
  SET_OPT_IN: 'agy.banked_resets.set_opt_in',
} as const;

/**
 * Server → daemon internal WS messages. Browsers are forbidden from sending any
 * `daemon.*` frame (`isBrowserForbiddenDaemonCommandType`), and the daemon only
 * executes this namespace, blocking spoofing through older servers.
 */
export const AGY_BANKED_RESETS_DAEMON_MSG = {
  LIST: 'daemon.agy_banked_resets.list',
  CONSUME: 'daemon.agy_banked_resets.consume',
  SET_OPT_IN: 'daemon.agy_banked_resets.set_opt_in',
} as const;

export type AgyBankedResetsMsgType =
  typeof AGY_BANKED_RESETS_MSG[keyof typeof AGY_BANKED_RESETS_MSG];

export const AGY_BANKED_RESETS_INELIGIBLE_REASON = {
  UNSPECIFIED: 'BANKED_QUOTA_RESET_INELIGIBLE_REASON_UNSPECIFIED',
  USAGE_BELOW_THRESHOLD: 'USAGE_BELOW_THRESHOLD',
} as const;

export const AGY_BANKED_RESETS_ERROR = {
  NO_AUTH: 'no_auth',
  AUTH_REQUIRED: 'auth_required',
  UNAUTHORIZED: 'unauthorized',
  OFFLINE: 'offline',
  PROJECT_MISSING: 'project_missing',
  CLAIM_UNCERTAIN: 'claim_uncertain',
  REQUEST_FAILED: 'request_failed',
  TIMEOUT: 'timeout',
  INVALID_PARAMS: 'invalid_params',
} as const;

/**
 * Synchronized end-to-end deadline budget across layers:
 * daemon total budget (45s: covers 30s CLI probe + HTTP attempt/retry + keyring)
 * < server unicast route TTL (50s) < web UI request timeout (55s).
 */
export const AGY_BANKED_RESETS_DAEMON_DEADLINE_MS = 45_000;
export const AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS = AGY_BANKED_RESETS_DAEMON_DEADLINE_MS + 5_000;
export const AGY_BANKED_RESETS_WEB_TIMEOUT_MS = AGY_BANKED_RESETS_SERVER_ROUTE_TTL_MS + 5_000;

export const AGY_BANKED_RESETS_REQUEST_TYPES = new Set<string>([
  AGY_BANKED_RESETS_MSG.LIST,
  AGY_BANKED_RESETS_MSG.CONSUME,
  AGY_BANKED_RESETS_MSG.SET_OPT_IN,
]);

export const AGY_BANKED_RESETS_RESPONSE_TYPES = new Set<string>([
  AGY_BANKED_RESETS_MSG.LIST_RESPONSE,
  AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE,
]);

export type AgyBankedResetsErrorCode =
  typeof AGY_BANKED_RESETS_ERROR[keyof typeof AGY_BANKED_RESETS_ERROR];

export interface AgyBankedReset {
  resetId: string;
  displayLabel: string;
  expireTime?: string;
  claimable: boolean;
  ineligibleReason?: string;
  remainingCount: number;
  bucketIds: string[];
}

export interface AgyBankedResetsList {
  resets: AgyBankedReset[];
  availableCount: number;
  optedIn: boolean;
  authRequired?: boolean;
}

export type AgyClaimOutcome = ResetCreditConsumeOutcome;

/** Normalize protobuf enum variants (`USAGE_BELOW_THRESHOLD`, prefixed enum, numeric code) safely. */
export function normalizeAgyIneligibleReason(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === 1) return AGY_BANKED_RESETS_INELIGIBLE_REASON.USAGE_BELOW_THRESHOLD;
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    trimmed === AGY_BANKED_RESETS_INELIGIBLE_REASON.UNSPECIFIED
    || trimmed === 'INELIGIBLE_REASON_UNSPECIFIED'
  ) {
    return undefined;
  }
  if (
    trimmed === AGY_BANKED_RESETS_INELIGIBLE_REASON.USAGE_BELOW_THRESHOLD
    || trimmed === 'QUOTA_SUMMARY_BANKED_RESET_INELIGIBLE_REASON_USAGE_BELOW_THRESHOLD'
    || trimmed === 'BANKED_QUOTA_RESET_INELIGIBLE_REASON_USAGE_BELOW_THRESHOLD'
  ) {
    return AGY_BANKED_RESETS_INELIGIBLE_REASON.USAGE_BELOW_THRESHOLD;
  }
  return trimmed;
}

/** Normalize one `QuotaSummaryBankedReset` from either snake_case or camelCase JSON. */
export function normalizeAgyBankedReset(raw: unknown): AgyBankedReset | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const rawId = rec.reset_id ?? rec.resetId;
  const resetId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!resetId) return undefined;

  const rawLabel = rec.display_label ?? rec.displayLabel;
  const displayLabel = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : resetId;

  const rawExpire = rec.expire_time ?? rec.expireTime;
  let expireTime: string | undefined;
  if (typeof rawExpire === 'string' && rawExpire.trim()) {
    expireTime = rawExpire.trim();
  } else if (rawExpire && typeof rawExpire === 'object') {
    const ts = rawExpire as Record<string, unknown>;
    if (typeof ts.seconds === 'number' && Number.isFinite(ts.seconds)) {
      expireTime = String(Math.trunc(ts.seconds));
    } else if (typeof ts.seconds === 'string' && /^\d+$/u.test(ts.seconds.trim())) {
      expireTime = ts.seconds.trim();
    }
  }

  const rawCount = rec.remaining_count ?? rec.remainingCount;
  let remainingCount = 1;
  if (typeof rawCount === 'number' && Number.isFinite(rawCount)) {
    remainingCount = Math.max(0, Math.floor(rawCount));
  } else if (typeof rawCount === 'string' && /^\d+$/u.test(rawCount.trim())) {
    remainingCount = Math.max(0, parseInt(rawCount.trim(), 10));
  }

  const rawBucketIds = rec.bucket_ids ?? rec.bucketIds;
  const bucketIds: string[] = [];
  if (Array.isArray(rawBucketIds)) {
    for (const id of rawBucketIds) {
      if (typeof id !== 'string') continue;
      const clean = id.trim();
      if (clean && !bucketIds.includes(clean)) bucketIds.push(clean);
    }
  }

  const ineligibleReason = normalizeAgyIneligibleReason(rec.ineligible_reason ?? rec.ineligibleReason);
  const rawClaimable = rec.claimable;
  const claimable = typeof rawClaimable === 'boolean'
    ? rawClaimable && remainingCount > 0
    : remainingCount > 0 && !ineligibleReason;

  return {
    resetId,
    displayLabel,
    ...(expireTime ? { expireTime } : {}),
    claimable,
    ...(ineligibleReason ? { ineligibleReason } : {}),
    remainingCount,
    bucketIds,
  };
}

/** Normalize an array of `banked_resets` / `bankedResets`, dropping invalid entries. */
export function normalizeAgyBankedResets(rawList: unknown): AgyBankedReset[] {
  if (!Array.isArray(rawList)) return [];
  const out: AgyBankedReset[] = [];
  for (const item of rawList) {
    const normalized = normalizeAgyBankedReset(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

/** Sum claimable remaining counts across banked reset entries. */
export function countAvailableAgyBankedResets(resets: readonly AgyBankedReset[]): number {
  let total = 0;
  for (const item of resets) {
    if (item.claimable && item.remainingCount > 0) {
      total += item.remainingCount;
    }
  }
  return total;
}

/** Project an AGY banked reset onto the shared `ResetCreditItem` shape for the web popover. */
export function agyBankedResetToCreditItem(reset: AgyBankedReset): ResetCreditItem {
  const status = reset.remainingCount === 0
    ? 'redeemed'
    : reset.claimable
      ? 'available'
      : 'ineligible';
  return {
    id: reset.resetId,
    title: reset.displayLabel,
    status,
    ...(reset.expireTime ? { expiresAt: reset.expireTime } : {}),
    remainingCount: reset.remainingCount,
    bucketIds: reset.bucketIds,
    claimable: reset.claimable,
    ...(reset.ineligibleReason ? { ineligibleReason: reset.ineligibleReason } : {}),
  };
}

export function normalizeAgyClaimOutcome(raw: unknown): AgyClaimOutcome {
  const val = typeof raw === 'string' ? raw.trim() : '';
  switch (val) {
    case 'reset':
    case 'claimed':
    case 'CLAIMED':
    case 'SUCCESS':
      return 'reset';
    case 'nothingToReset':
    case 'nothing_to_reset':
    case 'NOTHING_TO_RESET':
      return 'nothing_to_reset';
    case 'alreadyRedeemed':
    case 'already_redeemed':
    case 'ALREADY_REDEEMED':
    case 'ALREADY_EXISTS':
      return 'already_redeemed';
    case 'noCredits':
    case 'noCreditsAvailable':
    case 'no_credits':
    case 'NO_CREDITS':
      return 'no_credits';
    case 'ineligible':
    case 'INELIGIBLE':
    case 'USAGE_BELOW_THRESHOLD':
      return 'ineligible';
    default:
      return 'error';
  }
}
