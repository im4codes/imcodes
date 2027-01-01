import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ProviderQuotaGroup, ProviderQuotaMeta, ProviderQuotaWindow } from '../../shared/provider-quota.js';
import { formatProviderQuotaLabel } from '../../shared/provider-quota.js';
import {
  AGY_USAGE_CACHE_FILE_NAME,
  AGY_USAGE_CACHE_TTL_MS,
  AGY_USAGE_CLI_ARGS,
  AGY_USAGE_DEFAULT_TTL_MS,
  AGY_USAGE_FAILURE_BACKOFF_MS,
  AGY_USAGE_IDLE_SUPPRESS_MS,
  AGY_USAGE_INACTIVE_TTL_MS,
  AGY_USAGE_INACTIVE_WINDOW_MS,
  AGY_USAGE_INTERACTIVE_TTL_MS,
  AGY_USAGE_INTERACTIVE_WINDOW_MS,
  AGY_USAGE_KNOWN_GROUP_ORDER,
  AGY_USAGE_MAX_PERSISTED_AGE_MS,
  AGY_USAGE_TIMEOUT_MS,
  AGY_USAGE_TIER_TO_GROUP_ID,
  AGY_USAGE_TIER_TO_GROUP_LABEL,
  AGY_USAGE_WINDOW_LABEL,
  AGY_USAGE_WINDOW_MINS,
  parseAgyUsageBankedResetsJson,
} from '../../shared/agy-usage.js';
import type { AgyBankedReset } from '../../shared/agy-banked-resets.js';
import {
  AGY_CLI_PATH_ENV,
} from '../../shared/agy-agent.js';
import { resolveAgyBinary } from './providers/agy-sdk.js';
import { isIncognitoSession } from '../../shared/session-incognito-types.js';
import { execFileOffMain } from '../util/exec-helper.js';
import { imcodesStateDir, imcodesStatePath } from '../util/imcodes-state-dir.js';
import logger from '../util/logger.js';
import { applyHeadlessLinuxAgyAuthEnv } from './agy-incognito-isolation.js';

export { parseAgyUsageBankedResetsJson };

export interface AgyUsageQuota {
  quotaLabel?: string;
  quotaMeta: ProviderQuotaMeta;
  bankedResets?: AgyBankedReset[];
}

export type AgyUsageExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; cwd: string },
) => Promise<{ stdout: string; stderr: string }>;

export interface FetchAgyUsageQuotaOptions {
  forceRefresh?: boolean;
  execFn?: AgyUsageExecFn;
  binaryPath?: string;
  isInteracting?: boolean;
  lastActivityAt?: number;
  ttlMs?: number;
  timeoutMs?: number;
}

/** Classify errors using fixed categories and safe alphanumeric codes (never logging raw messages/paths/stdout/stderr). */
export function classifyAgyErrorForLog(err: unknown): { category: string; code?: string } {
  if (!err || typeof err !== 'object') return { category: 'unknown' };
  const record = err as { name?: unknown; code?: unknown; cause?: unknown };
  const name = typeof record.name === 'string' ? record.name : '';
  const rawCode = typeof record.code === 'string'
    ? record.code
    : (record.cause && typeof record.cause === 'object' && typeof (record.cause as { code?: unknown }).code === 'string')
      ? (record.cause as { code: string }).code
      : '';
  const safeCode = /^[A-Z0-9_]{1,40}$/u.test(rawCode) ? rawCode : undefined;
  let category = 'unknown';
  if (name === 'TimeoutError' || safeCode === 'ETIMEDOUT' || safeCode === 'ABORT_ERR') {
    category = 'timeout';
  } else if (name === 'AbortError') {
    category = 'aborted';
  } else if (name === 'SyntaxError') {
    category = 'invalid_json';
  } else if (name === 'TypeError') {
    category = 'request_type_error';
  } else if (safeCode) {
    category = 'process_or_network';
  }
  return safeCode ? { category, code: safeCode } : { category };
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'tier';
}

export function parseResetTimestamp(raw: string): number | undefined {
  const str = raw.trim();
  if (!str) return undefined;
  if (/Z|[+-]\d{2}:?\d{2}$/i.test(str)) {
    const ms = Date.parse(str);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  const match = str.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?:\s+[A-Za-z]+)?$/);
  if (match) {
    const localIso = `${match[1]}T${match[2].length === 5 ? match[2] + ':00' : match[2]}`;
    const d = new Date(localIso);
    const ms = d.getTime();
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  const parsedMs = Date.parse(str);
  return Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : undefined;
}

/**
 * Pure parser for `agy --print /usage` output (TSV or multi-space aligned columns).
 * Formats: 4 columns per line:
 *   `<Tier Label>\t<Window Label>\t<Remaining%>\t<Reset Time>`
 *
 * Rules:
 * - Lines not having exactly 4 tab- or multi-space-delimited columns are ignored.
 * - Known tiers mapped via PROVIDER_QUOTA_GROUP_ID; known order is Gemini first, then Claude/GPT.
 * - Unknown tiers get id = slug(rawLabel), label = rawLabel, appended after known groups in encounter order.
 * - Unknown window labels are ignored.
 * - Tiers with no valid windows are omitted.
 * - Used percent = clamp(0, 100, 100 - remainingPercent).
 * - Reset timestamp converted to epoch seconds (supporting ISO UTC and local time like "YYYY-MM-DD HH:mm CST").
 * - Returns undefined if no valid groups exist.
 * - Does NOT set legacy primary/secondary on the returned ProviderQuotaMeta.
 */
export function parseAgyUsageTsv(stdout: string | null | undefined): ProviderQuotaMeta | undefined {
  if (typeof stdout !== 'string' || !stdout.trim()) return undefined;

  const lines = stdout.split(/\r?\n/);
  const groupMap = new Map<string, {
    id: string;
    label: string;
    primary?: ProviderQuotaWindow;
    secondary?: ProviderQuotaWindow;
    order: number;
  }>();

  let unknownOrderCounter = AGY_USAGE_KNOWN_GROUP_ORDER.length;

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const cols = rawLine.includes('\t')
      ? rawLine.split('\t')
      : rawLine.trim().split(/\s{2,}/);
    if (cols.length !== 4) continue;

    const [rawTier, rawWindow, rawRemaining, rawResetsAt] = cols;
    const tier = rawTier.trim();
    const windowLabel = rawWindow.trim();
    const percentStr = rawRemaining.trim();
    const resetsAtStr = rawResetsAt.trim();

    // Map window label
    let windowDurationMins: number | undefined;
    let isPrimary: boolean | undefined;
    if (windowLabel === AGY_USAGE_WINDOW_LABEL.FIVE_HOUR) {
      windowDurationMins = AGY_USAGE_WINDOW_MINS.FIVE_HOUR;
      isPrimary = true;
    } else if (windowLabel === AGY_USAGE_WINDOW_LABEL.WEEKLY) {
      windowDurationMins = AGY_USAGE_WINDOW_MINS.WEEKLY;
      isPrimary = false;
    } else {
      continue;
    }

    // Remaining percent -> used percent (100 - remaining, clamp 0..100)
    const remainingNum = parseFloat(percentStr.replace('%', '').trim());
    if (!Number.isFinite(remainingNum)) continue;
    const usedPercent = Math.max(0, Math.min(100, Math.round((100 - remainingNum) * 100) / 100));

    // Resets at -> epoch seconds
    const resetsAt = parseResetTimestamp(resetsAtStr);

    const quotaWindow: ProviderQuotaWindow = {
      windowDurationMins,
      usedPercent,
      percentPrecision: 2,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    };

    const knownGroupId = AGY_USAGE_TIER_TO_GROUP_ID[tier];
    let groupId: string;
    let groupLabel: string;
    let order: number;

    if (knownGroupId) {
      groupId = knownGroupId;
      groupLabel = AGY_USAGE_TIER_TO_GROUP_LABEL[tier] ?? tier;
      order = AGY_USAGE_KNOWN_GROUP_ORDER.indexOf(knownGroupId);
      if (order < 0) order = 0;
    } else {
      groupId = slugify(tier);
      groupLabel = tier;
      const existing = groupMap.get(groupId);
      order = existing ? existing.order : unknownOrderCounter++;
    }

    let group = groupMap.get(groupId);
    if (!group) {
      group = { id: groupId, label: groupLabel, order };
      groupMap.set(groupId, group);
    }

    if (isPrimary) {
      group.primary = quotaWindow;
    } else {
      group.secondary = quotaWindow;
    }
  }

  const validGroups: ProviderQuotaGroup[] = [];
  const sortedEntries = Array.from(groupMap.values()).sort((a, b) => a.order - b.order);

  for (const entry of sortedEntries) {
    if (!entry.primary && !entry.secondary) continue;
    validGroups.push({
      id: entry.id,
      label: entry.label,
      ...(entry.primary ? { primary: entry.primary } : {}),
      ...(entry.secondary ? { secondary: entry.secondary } : {}),
    });
  }

  if (validGroups.length === 0) return undefined;
  return { groups: validGroups };
}

/**
 * Pure parser for `agy --output-format json --print /usage` output.
 * Parses high-precision float `remaining_fraction` (e.g. 0.8424968... -> used 15.75%, remaining 84.25%).
 */
export function parseAgyUsageJson(raw: string | null | undefined): ProviderQuotaMeta | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;

  let parsed: any;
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

  if (!parsed || typeof parsed !== 'object') return undefined;

  const rawGroups = parsed?.command?.data?.groups
    ?? parsed?.data?.groups
    ?? parsed?.groups;

  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    if (typeof parsed?.response === 'string' && parsed.response.trim()) {
      return parseAgyUsageTsv(parsed.response);
    }
    return undefined;
  }

  const groupMap = new Map<string, {
    id: string;
    label: string;
    primary?: ProviderQuotaWindow;
    secondary?: ProviderQuotaWindow;
    order: number;
  }>();

  let unknownOrderCounter = AGY_USAGE_KNOWN_GROUP_ORDER.length;

  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const tier = typeof rawGroup.name === 'string' ? rawGroup.name.trim() : '';
    if (!tier) continue;

    const buckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;

      const windowLabel = typeof bucket.name === 'string' ? bucket.name.trim() : '';
      const windowKey = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : '';

      let windowDurationMins: number | undefined;
      let isPrimary: boolean | undefined;

      if (windowKey === '5h' || windowLabel === AGY_USAGE_WINDOW_LABEL.FIVE_HOUR) {
        windowDurationMins = AGY_USAGE_WINDOW_MINS.FIVE_HOUR;
        isPrimary = true;
      } else if (windowKey === 'weekly' || windowKey === '7d' || windowLabel === AGY_USAGE_WINDOW_LABEL.WEEKLY) {
        windowDurationMins = AGY_USAGE_WINDOW_MINS.WEEKLY;
        isPrimary = false;
      } else {
        continue;
      }

      let usedPercent: number | undefined;
      if (typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)) {
        // `remaining_fraction` is a ratio, not a percentage. Values slightly
        // above 1 are valid upstream rounding/overage values and clamp to 0%
        // used; only `remaining_percent` uses the 0..100 percentage semantics.
        usedPercent = Math.max(0, Math.min(100, Math.round((1 - bucket.remaining_fraction) * 10000) / 100));
      } else if (typeof bucket.remaining_percent === 'number' && Number.isFinite(bucket.remaining_percent)) {
        usedPercent = Math.max(0, Math.min(100, Math.round((100 - bucket.remaining_percent) * 100) / 100));
      }

      if (usedPercent === undefined) continue;

      const resetTimeStr = typeof bucket.reset_time === 'string'
        ? bucket.reset_time
        : (typeof bucket.resets_at === 'string' ? bucket.resets_at : '');
      const resetsAt = resetTimeStr ? parseResetTimestamp(resetTimeStr) : undefined;

      const quotaWindow: ProviderQuotaWindow = {
        windowDurationMins,
        usedPercent,
        percentPrecision: 2,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };

      const knownGroupId = AGY_USAGE_TIER_TO_GROUP_ID[tier];
      let groupId: string;
      let groupLabel: string;
      let order: number;

      if (knownGroupId) {
        groupId = knownGroupId;
        groupLabel = AGY_USAGE_TIER_TO_GROUP_LABEL[tier] ?? tier;
        order = AGY_USAGE_KNOWN_GROUP_ORDER.indexOf(knownGroupId);
        if (order < 0) order = 0;
      } else {
        groupId = slugify(tier);
        groupLabel = tier;
        const existing = groupMap.get(groupId);
        order = existing ? existing.order : unknownOrderCounter++;
      }

      let group = groupMap.get(groupId);
      if (!group) {
        group = { id: groupId, label: groupLabel, order };
        groupMap.set(groupId, group);
      }

      if (isPrimary) {
        group.primary = quotaWindow;
      } else {
        group.secondary = quotaWindow;
      }
    }
  }

  const validGroups: ProviderQuotaGroup[] = [];
  const sortedEntries = Array.from(groupMap.values()).sort((a, b) => a.order - b.order);

  for (const entry of sortedEntries) {
    if (!entry.primary && !entry.secondary) continue;
    validGroups.push({
      id: entry.id,
      label: entry.label,
      ...(entry.primary ? { primary: entry.primary } : {}),
      ...(entry.secondary ? { secondary: entry.secondary } : {}),
    });
  }

  if (validGroups.length === 0) {
    if (typeof parsed?.response === 'string' && parsed.response.trim()) {
      return parseAgyUsageTsv(parsed.response);
    }
    return undefined;
  }
  return { groups: validGroups };
}

/**
 * Unified parser for `agy` usage probe output.
 * Tries JSON format first (providing high precision 2-decimal floats from `remaining_fraction`),
 * then falls back to TSV / column-aligned text.
 */
export function parseAgyUsageOutput(stdout: string | null | undefined): ProviderQuotaMeta | undefined {
  if (typeof stdout !== 'string' || !stdout.trim()) return undefined;
  const jsonMeta = parseAgyUsageJson(stdout);
  if (jsonMeta) return jsonMeta;
  return parseAgyUsageTsv(stdout);
}

async function defaultExecAgyProbe(
  file: string,
  args: string[],
  options: { timeout: number; cwd: string },
): Promise<{ stdout: string; stderr: string }> {
  const env = applyHeadlessLinuxAgyAuthEnv({
    ...process.env,
    BROWSER: 'false',
    NO_BROWSER: '1',
  });
  const result = await execFileOffMain(file, args, {
    cwd: options.cwd,
    env,
    timeout: options.timeout,
    maxBuffer: 1024 * 1024,
  });
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

let cache: { at: number; value: AgyUsageQuota | null } | null = null;
let inflight: Promise<AgyUsageQuota | null> | null = null;
let lastActivityAt = 0;
let lastFailureAt = 0;
let diskLoaded = false;
let customExecFn: AgyUsageExecFn | null = null;

export interface ResolveAgyUsageTtlOptions {
  isInteracting?: boolean;
  lastActivityAt?: number;
  now?: number;
}

export function resolveAgyUsageTtl(opts?: ResolveAgyUsageTtlOptions): number {
  const isInteracting = opts?.isInteracting ?? false;
  const now = opts?.now ?? Date.now();
  const activityAt = opts?.lastActivityAt !== undefined ? opts.lastActivityAt : lastActivityAt;

  if (isInteracting || (activityAt > 0 && now - activityAt < AGY_USAGE_INTERACTIVE_WINDOW_MS)) {
    return AGY_USAGE_INTERACTIVE_TTL_MS;
  }

  if (activityAt === 0 || now - activityAt >= AGY_USAGE_INACTIVE_WINDOW_MS) {
    return AGY_USAGE_INACTIVE_TTL_MS;
  }

  return AGY_USAGE_DEFAULT_TTL_MS;
}

export function getLastAgyQuotaActivityAt(): number {
  return lastActivityAt;
}

export function recordAgyQuotaActivity(now = Date.now()): void {
  lastActivityAt = now;
}

export function peekAgyUsageQuotaCached(): AgyUsageQuota | null {
  loadPersistedCacheOnce();
  return cache?.value ?? null;
}

export function setAgyUsageExecFn(fn: AgyUsageExecFn | null): void {
  customExecFn = fn;
}

function loadPersistedCacheOnce(): void {
  if (diskLoaded) return;
  diskLoaded = true;
  if (cache) return;
  try {
    const cachePath = imcodesStatePath(AGY_USAGE_CACHE_FILE_NAME);
    if (!existsSync(cachePath)) return;
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as { at?: number; value?: AgyUsageQuota | null };
    if (
      parsed
      && typeof parsed.at === 'number'
      && parsed.value
      && Date.now() - parsed.at < AGY_USAGE_MAX_PERSISTED_AGE_MS
    ) {
      cache = { at: parsed.at, value: parsed.value };
    }
  } catch {
    // Missing, unreadable, or invalid JSON — treat as no cache
  }
}

function persistCache(entry: { at: number; value: AgyUsageQuota | null }): void {
  if (!entry.value) return;
  try {
    const cacheDir = imcodesStateDir();
    const cachePath = imcodesStatePath(AGY_USAGE_CACHE_FILE_NAME);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify(entry), 'utf8');
  } catch (err) {
    logger.debug(classifyAgyErrorForLog(err), 'agy usage quota cache persist failed');
  }
}

function deletePersistedCache(): void {
  try {
    rmSync(imcodesStatePath(AGY_USAGE_CACHE_FILE_NAME), { force: true });
  } catch {
    // ignore
  }
}

async function executeProbe(execFn?: AgyUsageExecFn, binaryPath?: string, timeoutMs?: number): Promise<string> {
  const explicitBinaryPath = binaryPath?.trim();
  const envBinaryPath = process.env[AGY_CLI_PATH_ENV]?.trim();
  if (process.env.VITEST && !execFn && !customExecFn && !explicitBinaryPath && !envBinaryPath) {
    throw new Error('agy usage quota probe skipped under VITEST without explicit binaryPath, AGY_CLI_PATH_ENV, or execFn');
  }
  const runner = execFn ?? customExecFn ?? defaultExecAgyProbe;
  const { executable, prependArgs } = resolveAgyBinary(explicitBinaryPath ? { binaryPath: explicitBinaryPath } : undefined);
  const args = [...prependArgs, ...AGY_USAGE_CLI_ARGS];
  const stateDir = imcodesStateDir();
  const cwd = existsSync(stateDir) ? stateDir : tmpdir();
  const effectiveTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(AGY_USAGE_TIMEOUT_MS, Math.floor(timeoutMs))
    : AGY_USAGE_TIMEOUT_MS;
  const { stdout } = await runner(executable, args, { timeout: effectiveTimeout, cwd });
  return stdout;
}

/**
 * Fetches usage quota snapshot from `agy --print /usage`.
 *
 * Guarantees:
 * - Dynamic cadence: 10m interactive, 15m default, 30m inactive.
 * - Single-flight: concurrent callers share one in-flight probe.
 * - Dynamic TTL cache: serves memory/disk cache without hitting process.
 * - Persisted snapshot: survives daemon restart, dropped if older than 24h.
 * - Failure backoff (5 min): prevents retry storms on auth/network errors.
 * - On-demand forceRefresh: bypasses TTL, backoff, and inactive gate.
 * - Never throws to callers; returns last good snapshot on error.
 */
export async function fetchAgyUsageQuota(
  optsOrForce?: boolean | FetchAgyUsageQuotaOptions,
): Promise<AgyUsageQuota | null> {
  const force = typeof optsOrForce === 'boolean' ? optsOrForce : !!optsOrForce?.forceRefresh;
  const execFn = typeof optsOrForce === 'object' && optsOrForce ? optsOrForce.execFn : undefined;
  const binaryPath = typeof optsOrForce === 'object' && optsOrForce ? optsOrForce.binaryPath : undefined;
  const timeoutMs = typeof optsOrForce === 'object' && optsOrForce ? optsOrForce.timeoutMs : undefined;
  const optionsObj = typeof optsOrForce === 'object' && optsOrForce ? optsOrForce : undefined;

  loadPersistedCacheOnce();
  const now = Date.now();

  const effectiveTtl = optionsObj?.ttlMs ?? resolveAgyUsageTtl({
    isInteracting: optionsObj?.isInteracting,
    lastActivityAt: optionsObj?.lastActivityAt,
    now,
  });

  // Fresh cache (served within dynamic TTL unless forceRefresh)
  if (!force && cache && now - cache.at < effectiveTtl) {
    return cache.value;
  }

  // Failure backoff
  if (!force && lastFailureAt > 0 && now - lastFailureAt < AGY_USAGE_FAILURE_BACKOFF_MS) {
    return cache?.value ?? null;
  }

  // Single flight
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const stdout = await executeProbe(execFn, binaryPath, timeoutMs);
      const quotaMeta = parseAgyUsageOutput(stdout);
      const bankedResets = parseAgyUsageBankedResetsJson(stdout);
      if (quotaMeta) {
        const quotaLabel = formatProviderQuotaLabel(quotaMeta);
        const value: AgyUsageQuota = {
          quotaMeta,
          ...(quotaLabel ? { quotaLabel } : {}),
          ...(bankedResets !== undefined ? { bankedResets } : {}),
        };
        cache = { at: Date.now(), value };
        persistCache(cache);
        lastFailureAt = 0;
        return cache.value;
      }
      lastFailureAt = Date.now();
      return cache?.value ?? null;
    } catch (err) {
      logger.debug(classifyAgyErrorForLog(err), 'agy usage quota fetch failed');
      lastFailureAt = Date.now();
      return cache?.value ?? null;
    }
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}

/**
 * Refresh quota metadata for all agy-sdk sessions, and persist/broadcast any change.
 * Throttled by dynamic TTL cache so calling it on turn completion is safe and non-blocking.
 */
export async function refreshAgyQuotaMetadata(
  optsOrForce?: boolean | FetchAgyUsageQuotaOptions,
): Promise<AgyUsageQuota | null> {
  const quota = await fetchAgyUsageQuota(optsOrForce).catch(() => null);
  if (!quota) return null;
  const { listSessions, upsertSession } = await import('../store/session-store.js');
  const { persistSessionRecord } = await import('./session-manager.js');
  const { providerQuotaMetaEquals, pruneExpiredProviderQuotaMeta } = await import('../../shared/provider-quota.js');
  const nextQuotaPruned = pruneExpiredProviderQuotaMeta(quota.quotaMeta).hadExpiredWindows ? true : undefined;
  for (const session of listSessions()) {
    if (session.agentType !== 'agy-sdk' || isIncognitoSession(session)) continue;
    if (
      session.quotaLabel !== quota.quotaLabel
      || !providerQuotaMetaEquals(session.quotaMeta, quota.quotaMeta)
      || Boolean(session.quotaPruned) !== Boolean(nextQuotaPruned)
    ) {
      const next = {
        ...session,
        quotaLabel: quota.quotaLabel,
        quotaMeta: quota.quotaMeta,
        quotaPruned: nextQuotaPruned,
        updatedAt: Date.now(),
      };
      upsertSession(next);
      persistSessionRecord(next, next.name);
    }
  }
  return quota;
}

/** Test seam — reset cache and activity state. */
export function __resetAgyUsageQuotaCache(): void {
  cache = null;
  inflight = null;
  diskLoaded = false;
  lastActivityAt = 0;
  lastFailureAt = 0;
  customExecFn = null;
  deletePersistedCache();
}
