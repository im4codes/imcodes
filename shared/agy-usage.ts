import { PROVIDER_QUOTA_GROUP_ID, PROVIDER_QUOTA_GROUP_LABEL } from './agy-agent.js';
import { normalizeAgyBankedResets, type AgyBankedReset } from './agy-banked-resets.js';

/** CLI arguments used to probe quota/usage from `agy`. */
export const AGY_USAGE_CLI_ARGS = ['--output-format', 'json', '--print', '/usage'] as const;

/** Raw tier labels reported by `agy --print /usage`. */
export const AGY_USAGE_TIER_LABEL = {
  GEMINI: 'Gemini Models',
  CLAUDE_GPT: 'Claude and GPT models',
} as const;

/** Known tier label to canonical quota group ID mapping. */
export const AGY_USAGE_TIER_TO_GROUP_ID: Readonly<Record<string, string>> = {
  [AGY_USAGE_TIER_LABEL.GEMINI]: PROVIDER_QUOTA_GROUP_ID.GEMINI,
  [AGY_USAGE_TIER_LABEL.CLAUDE_GPT]: PROVIDER_QUOTA_GROUP_ID.CLAUDE_GPT,
};

/** Known tier label to product display label mapping. */
export const AGY_USAGE_TIER_TO_GROUP_LABEL: Readonly<Record<string, string>> = {
  [AGY_USAGE_TIER_LABEL.GEMINI]: PROVIDER_QUOTA_GROUP_LABEL.GEMINI,
  [AGY_USAGE_TIER_LABEL.CLAUDE_GPT]: PROVIDER_QUOTA_GROUP_LABEL.CLAUDE_GPT,
};

/** Canonical display ordering for known quota groups. */
export const AGY_USAGE_KNOWN_GROUP_ORDER: readonly string[] = [
  PROVIDER_QUOTA_GROUP_ID.GEMINI,
  PROVIDER_QUOTA_GROUP_ID.CLAUDE_GPT,
];

/** Raw window labels reported by `agy --print /usage`. */
export const AGY_USAGE_WINDOW_LABEL = {
  FIVE_HOUR: 'Five Hour Limit Remaining',
  WEEKLY: 'Weekly Limit Remaining',
} as const;

/** Window durations in minutes. */
export const AGY_USAGE_WINDOW_MINS = {
  FIVE_HOUR: 300,
  WEEKLY: 10080,
} as const;

/** Window label to duration in minutes mapping. */
export const AGY_USAGE_WINDOW_LABEL_TO_MINS: Readonly<Record<string, number>> = {
  [AGY_USAGE_WINDOW_LABEL.FIVE_HOUR]: AGY_USAGE_WINDOW_MINS.FIVE_HOUR,
  [AGY_USAGE_WINDOW_LABEL.WEEKLY]: AGY_USAGE_WINDOW_MINS.WEEKLY,
};

/** Quota refresh TTL when any agy session is actively interacting (10 min). */
export const AGY_USAGE_INTERACTIVE_TTL_MS = 10 * 60 * 1000;

/** Default background refresh TTL for agy usage quota (15 min). */
export const AGY_USAGE_DEFAULT_TTL_MS = 15 * 60 * 1000;

/** Quota refresh TTL when agy sessions are inactive (30 min). */
export const AGY_USAGE_INACTIVE_TTL_MS = 30 * 60 * 1000;

/** Throttle TTL for caching usage probe results (15 min default). */
export const AGY_USAGE_CACHE_TTL_MS = AGY_USAGE_DEFAULT_TTL_MS;

/** Window within which an agy session is considered actively interacting (10 min). */
export const AGY_USAGE_INTERACTIVE_WINDOW_MS = 10 * 60 * 1000;

/** Window after which an idle agy session is considered inactive (30 min). */
export const AGY_USAGE_INACTIVE_WINDOW_MS = 30 * 60 * 1000;

/** Inactive suppression threshold (30 min). */
export const AGY_USAGE_IDLE_SUPPRESS_MS = AGY_USAGE_INACTIVE_WINDOW_MS;

/** Failure backoff interval before retrying a failed probe (5 min). */
export const AGY_USAGE_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

/** Hard timeout for running `agy --print /usage` (30 s). */
export const AGY_USAGE_TIMEOUT_MS = 30 * 1000;

/** Maximum age for persisted cache snapshot across restarts (24 h). */
export const AGY_USAGE_MAX_PERSISTED_AGE_MS = 24 * 60 * 60 * 1000;

/** File name for persisting quota snapshot on disk. */
export const AGY_USAGE_CACHE_FILE_NAME = 'agy-usage-quota.json' as const;

/**
 * Extract `banked_resets` / `bankedResets` from parsed `/usage` JSON or
 * `retrieveUserQuotaSummary` response objects. Returns `undefined` when omitted
 * by backend or CLI (e.g. experiment disabled), or an array (possibly empty)
 * when explicitly present.
 */
export function parseAgyBankedResetsFromPayload(parsed: unknown): AgyBankedReset[] | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const rec = parsed as Record<string, any>;
  const candidates = [
    rec?.command?.data?.banked_resets,
    rec?.command?.data?.bankedResets,
    rec?.data?.banked_resets,
    rec?.data?.bankedResets,
    rec?.banked_resets,
    rec?.bankedResets,
  ];
  for (const raw of candidates) {
    if (Array.isArray(raw)) return normalizeAgyBankedResets(raw);
  }
  return undefined;
}

/**
 * Parse `banked_resets` / `bankedResets` from raw stdout produced by
 * `agy --output-format json --print /usage` (tolerating leading/trailing logs).
 */
export function parseAgyUsageBankedResetsJson(raw: string | null | undefined): AgyBankedReset[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1));
      } catch {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  return parseAgyBankedResetsFromPayload(parsed);
}
