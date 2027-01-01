export interface ProviderQuotaWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
  percentPrecision?: number;
}

export interface ProviderQuotaGroup {
  id: string;
  label: string;
  primary?: ProviderQuotaWindow | null;
  secondary?: ProviderQuotaWindow | null;
}

export interface ProviderQuotaMeta {
  primary?: ProviderQuotaWindow | null;
  secondary?: ProviderQuotaWindow | null;
  groups?: ProviderQuotaGroup[];
}

function formatPercent(value: number | undefined, precision?: number): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.max(0, Math.min(100, value));
  if (typeof precision === 'number' && precision >= 0) {
    return `${clamped.toFixed(precision)}%`;
  }
  return `${Math.round(clamped)}%`;
}

function formatWindowDuration(value: number | undefined, fallback: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  const rounded = Math.max(1, Math.round(value));
  if (rounded % (60 * 24) === 0) return `${rounded / (60 * 24)}d`;
  if (rounded % 60 === 0) return `${rounded / 60}h`;
  return `${rounded}m`;
}

export function formatRemainingTime(epochSeconds: number | undefined, nowMs = Date.now()): string | undefined {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds)) return undefined;
  const diffMs = Math.max(0, epochSeconds * 1000 - nowMs);
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d${String(hours).padStart(2, '0')}h`;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m`;
}

export function formatResetDateTime(epochSeconds: number | undefined): string | undefined {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds)) return undefined;
  const date = new Date(epochSeconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${month}/${day} ${hh}:${mm}`;
}

export interface FormatProviderQuotaOptions {
  precision?: number;
}

/**
 * Strips decimal places from percentage values in a pre-formatted quota string
 * (e.g. "5.45%" -> "5%", "12.00%" -> "12%").
 * Used on mobile viewports to prevent line overflow and unnecessary wrapping.
 */
export function stripPercentDecimals(label: string): string;
export function stripPercentDecimals(label: string | null | undefined): string | null | undefined;
export function stripPercentDecimals(label: string | null | undefined): string | null | undefined {
  if (typeof label !== 'string' || !label) return label;
  return label.replace(/(\d+)\.(\d+)%/g, (_match, intPart, decPart) => {
    const num = parseFloat(`${intPart}.${decPart}`);
    return `${Math.round(num)}%`;
  });
}

function formatQuotaWindow(
  window: ProviderQuotaWindow | null | undefined,
  fallbackWindowLabel: string,
  nowMs: number,
  includeResetDateTime = true,
  precisionOverride?: number,
): string | undefined {
  if (!window) return undefined;
  const parts = [formatWindowDuration(window.windowDurationMins, fallbackWindowLabel)];
  // The percent is only known for some sources (Codex always; the token-free
  // Claude rate_limit_event omits it when healthy). Show it only when present
  // rather than a bare "—" placeholder.
  const precision = precisionOverride !== undefined ? precisionOverride : window.percentPrecision;
  const percent = formatPercent(window.usedPercent, precision);
  if (percent) parts.push(percent);
  const remaining = formatRemainingTime(window.resetsAt, nowMs);
  if (remaining) parts.push(remaining);
  if (includeResetDateTime) {
    const resetAt = formatResetDateTime(window.resetsAt);
    if (resetAt) parts.push(resetAt);
  }
  return parts.join(' ');
}

function formatQuotaGroup(
  group: ProviderQuotaGroup,
  nowMs: number,
  labels: { primary: string; secondary: string },
  includeResetDateTime: boolean,
  precisionOverride?: number,
): string | undefined {
  const windowParts = [
    formatQuotaWindow(group.primary, labels.primary, nowMs, includeResetDateTime, precisionOverride),
    formatQuotaWindow(group.secondary, labels.secondary, nowMs, includeResetDateTime, precisionOverride),
  ].filter((value): value is string => !!value);
  if (windowParts.length === 0) return undefined;
  const labelPrefix = group.label ? `${group.label} ` : '';
  return `${labelPrefix}${windowParts.join(' · ')}`;
}

export function formatProviderQuotaLabel(
  meta: ProviderQuotaMeta | null | undefined,
  nowMs = Date.now(),
  labelsOrOptions?: { primary: string; secondary: string } | FormatProviderQuotaOptions,
  options?: FormatProviderQuotaOptions,
): string | undefined {
  let labels: { primary: string; secondary: string } = { primary: '5h', secondary: '7d' };
  let opts = options;
  if (labelsOrOptions) {
    if ('primary' in labelsOrOptions || 'secondary' in labelsOrOptions) {
      labels = labelsOrOptions as { primary: string; secondary: string };
    } else {
      opts = labelsOrOptions as FormatProviderQuotaOptions;
    }
  }
  const precision = opts?.precision;
  if (meta?.groups && meta.groups.length > 0) {
    const groupParts = meta.groups
      .map((group) => formatQuotaGroup(group, nowMs, labels, false, precision))
      .filter((value): value is string => !!value);
    return groupParts.length > 0 ? groupParts.join(' | ') : undefined;
  }
  const parts = [
    formatQuotaWindow(meta?.primary, labels.primary, nowMs, true, precision),
    formatQuotaWindow(meta?.secondary, labels.secondary, nowMs, true, precision),
  ].filter((value): value is string => !!value);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function formatProviderQuotaTitle(
  meta: ProviderQuotaMeta | null | undefined,
  nowMs = Date.now(),
  labelsOrOptions?: { primary: string; secondary: string } | FormatProviderQuotaOptions,
  options?: FormatProviderQuotaOptions,
): string | undefined {
  let labels: { primary: string; secondary: string } = { primary: '5h', secondary: '7d' };
  let opts = options;
  if (labelsOrOptions) {
    if ('primary' in labelsOrOptions || 'secondary' in labelsOrOptions) {
      labels = labelsOrOptions as { primary: string; secondary: string };
    } else {
      opts = labelsOrOptions as FormatProviderQuotaOptions;
    }
  }
  const precision = opts?.precision;
  if (meta?.groups && meta.groups.length > 0) {
    const groupLines = meta.groups
      .map((group) => formatQuotaGroup(group, nowMs, labels, true, precision))
      .filter((value): value is string => !!value);
    return groupLines.length > 0 ? groupLines.join('\n') : undefined;
  }
  const parts = [
    formatQuotaWindow(meta?.primary, labels.primary, nowMs, true, precision),
    formatQuotaWindow(meta?.secondary, labels.secondary, nowMs, true, precision),
  ].filter((value): value is string => !!value);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function quotaWindowEquals(a: ProviderQuotaWindow | null | undefined, b: ProviderQuotaWindow | null | undefined): boolean {
  return (a?.usedPercent ?? null) === (b?.usedPercent ?? null)
    && (a?.windowDurationMins ?? null) === (b?.windowDurationMins ?? null)
    && (a?.resetsAt ?? null) === (b?.resetsAt ?? null)
    && (a?.percentPrecision ?? null) === (b?.percentPrecision ?? null);
}

function quotaGroupEquals(a: ProviderQuotaGroup, b: ProviderQuotaGroup): boolean {
  return a.id === b.id
    && a.label === b.label
    && quotaWindowEquals(a.primary, b.primary)
    && quotaWindowEquals(a.secondary, b.secondary);
}

function quotaGroupsEquals(a: ProviderQuotaGroup[] | undefined, b: ProviderQuotaGroup[] | undefined): boolean {
  const aLen = a?.length ?? 0;
  const bLen = b?.length ?? 0;
  if (aLen === 0 && bLen === 0) return true;
  if (aLen !== bLen || !a || !b) return false;
  for (let i = 0; i < aLen; i++) {
    if (!quotaGroupEquals(a[i]!, b[i]!)) return false;
  }
  return true;
}

export function providerQuotaMetaEquals(a: ProviderQuotaMeta | null | undefined, b: ProviderQuotaMeta | null | undefined): boolean {
  return quotaWindowEquals(a?.primary, b?.primary)
    && quotaWindowEquals(a?.secondary, b?.secondary)
    && quotaGroupsEquals(a?.groups, b?.groups);
}

export const PROVIDER_QUOTA_WINDOW_MINS = Object.freeze({
  FIVE_HOUR: 300,
  SEVEN_DAY: 10_080,
} as const);

export const PROVIDER_QUOTA_WINDOW_TOLERANCE_MINS = 15;
export const PROVIDER_QUOTA_CYCLE_SEPARATION_SECS = PROVIDER_QUOTA_WINDOW_TOLERANCE_MINS * 60;
export const PROVIDER_QUOTA_MAX_GROUPS = 8;
export const PROVIDER_QUOTA_GROUP_LABEL_MAX_CHARS = 64;
export const PROVIDER_QUOTA_GROUP_ID_MAX_CHARS = 64;
export const PROVIDER_QUOTA_TEXT_MAX_CHARS = 1_024;

export interface PrunedProviderQuotaResult {
  meta: ProviderQuotaMeta | undefined;
  hadWindows: boolean;
  hadExpiredWindows: boolean;
}

export interface PrunedSessionQuotaFields {
  quotaLabel: string | null;
  quotaUsageLabel: string | null;
  quotaMeta: ProviderQuotaMeta | null;
  allExpired: boolean;
  hadExpiredWindows: boolean;
}

/**
 * Return true iff a quota window carries a finite positive reset timestamp
 * that has already passed (`resetsAt * 1000 <= nowMs`). Windows without
 * `resetsAt` are never treated as expired.
 */
export function isProviderQuotaWindowExpired(
  window: ProviderQuotaWindow | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!window) return false;
  if (typeof window.resetsAt !== 'number' || !Number.isFinite(window.resetsAt) || window.resetsAt <= 0) {
    return false;
  }
  return window.resetsAt * 1000 <= nowMs;
}

/**
 * Drop expired windows from `primary`, `secondary`, and `groups` while keeping
 * active windows verbatim (preserving fields like `percentPrecision`).
 * A group is dropped only when both its `primary` and `secondary` become empty.
 */
export function pruneExpiredProviderQuotaMeta(
  meta: ProviderQuotaMeta | null | undefined,
  nowMs = Date.now(),
): PrunedProviderQuotaResult {
  if (!meta) {
    return { meta: undefined, hadWindows: false, hadExpiredWindows: false };
  }
  let hadWindows = false;
  let hadExpiredWindows = false;

  const filterWindow = (w: ProviderQuotaWindow | null | undefined): ProviderQuotaWindow | undefined => {
    if (!w) return undefined;
    hadWindows = true;
    if (isProviderQuotaWindowExpired(w, nowMs)) {
      hadExpiredWindows = true;
      return undefined;
    }
    return w;
  };

  const primary = filterWindow(meta.primary);
  const secondary = filterWindow(meta.secondary);
  let groups: ProviderQuotaGroup[] | undefined;
  if (Array.isArray(meta.groups) && meta.groups.length > 0) {
    const kept: ProviderQuotaGroup[] = [];
    for (const group of meta.groups) {
      if (!group) continue;
      const gp = filterWindow(group.primary);
      const gs = filterWindow(group.secondary);
      if (!gp && !gs) continue;
      kept.push({
        id: group.id,
        label: group.label,
        ...(gp ? { primary: gp } : {}),
        ...(gs ? { secondary: gs } : {}),
      });
    }
    if (kept.length > 0) groups = kept;
  }

  if (!primary && !secondary && !groups) {
    return { meta: undefined, hadWindows, hadExpiredWindows };
  }
  if (!hadExpiredWindows) {
    return { meta, hadWindows, hadExpiredWindows: false };
  }
  return {
    meta: {
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {}),
      ...(groups ? { groups } : {}),
    },
    hadWindows,
    hadExpiredWindows: true,
  };
}

/**
 * Prune expired windows from a session's quota tuple (`quotaLabel`,
 * `quotaUsageLabel`, `quotaMeta`). When all structured windows expired, clears
 * both `quotaMeta` and `quotaLabel` so callers never republish dead reset
 * snapshots. Non-window `quotaUsageLabel` values are always preserved.
 */
export function pruneExpiredSessionQuotaFields(
  input: {
    quotaLabel?: string | null;
    quotaUsageLabel?: string | null;
    quotaMeta?: ProviderQuotaMeta | null;
  },
  nowMs = Date.now(),
): PrunedSessionQuotaFields {
  const rawLabel = sanitizeProviderQuotaText(input.quotaLabel) ?? null;
  const quotaUsageLabel = sanitizeProviderQuotaText(input.quotaUsageLabel) ?? null;
  const pruned = pruneExpiredProviderQuotaMeta(input.quotaMeta, nowMs);
  if (pruned.hadWindows && !pruned.meta) {
    return {
      quotaLabel: null,
      quotaUsageLabel,
      quotaMeta: null,
      allExpired: true,
      hadExpiredWindows: true,
    };
  }
  if (pruned.hadExpiredWindows && pruned.meta) {
    return {
      quotaLabel: formatProviderQuotaLabel(pruned.meta, nowMs) ?? null,
      quotaUsageLabel,
      quotaMeta: pruned.meta,
      allExpired: false,
      hadExpiredWindows: true,
    };
  }
  return {
    quotaLabel: rawLabel,
    quotaUsageLabel,
    quotaMeta: pruned.meta ?? null,
    allExpired: false,
    hadExpiredWindows: false,
  };
}

/**
 * Prune a live/cached provider quota candidate (`{ quotaLabel, quotaMeta }`) by
 * reset timestamp. Returns `null` when all structured windows have expired so
 * callers never let a disk-restored cache re-inject dead quota over pruned data.
 */
export function pruneLiveQuotaCandidate<T extends { quotaLabel?: string | null; quotaMeta?: ProviderQuotaMeta | null }>(
  quota: T | null | undefined,
  nowMs = Date.now(),
): { quotaLabel: string; quotaMeta: ProviderQuotaMeta; hadExpiredWindows: boolean } | null {
  if (!quota) return null;
  const pruned = pruneExpiredSessionQuotaFields({
    quotaLabel: quota.quotaLabel ?? null,
    quotaMeta: quota.quotaMeta ?? null,
  }, nowMs);
  if (pruned.allExpired || !pruned.quotaMeta) return null;
  return {
    quotaLabel: pruned.quotaLabel ?? '',
    quotaMeta: pruned.quotaMeta,
    hadExpiredWindows: pruned.hadExpiredWindows,
  };
}

/**
 * Project a raw session object's quota fields for browser broadcast without
 * mutating the raw input (so persistence layers keep exact update intent).
 * Returns the original reference unchanged when nothing expired.
 */
export function projectSessionQuotaForBroadcast<T extends Record<string, unknown>>(
  session: T,
  nowMs = Date.now(),
): T {
  const hasLabel = 'quotaLabel' in session;
  const hasMeta = 'quotaMeta' in session;
  if (!hasLabel && !hasMeta) return session;
  const rawMeta = coerceProviderQuotaMeta(session.quotaMeta) ?? null;
  const pruned = pruneExpiredSessionQuotaFields({
    quotaLabel: typeof session.quotaLabel === 'string' ? session.quotaLabel : null,
    quotaUsageLabel: typeof session.quotaUsageLabel === 'string' ? session.quotaUsageLabel : null,
    quotaMeta: rawMeta,
  }, nowMs);
  if (!pruned.hadExpiredWindows) return session;
  const next: Record<string, unknown> = { ...session };
  if (pruned.allExpired) {
    delete next.quotaLabel;
    delete next.quotaMeta;
  } else {
    next.quotaLabel = pruned.quotaLabel;
    next.quotaMeta = pruned.quotaMeta;
  }
  return next as T;
}

function getWindowResetForCycleComparison(
  primary: ProviderQuotaWindow | null | undefined,
  secondary: ProviderQuotaWindow | null | undefined,
): { sevenDay: number | null; fiveHour: number | null; any: number | null } {
  let sevenDay: number | null = null;
  let fiveHour: number | null = null;
  let any: number | null = null;
  for (const w of [primary, secondary]) {
    if (!w || typeof w.resetsAt !== 'number' || !Number.isFinite(w.resetsAt) || w.resetsAt <= 0) continue;
    if (any === null || w.resetsAt > any) any = w.resetsAt;
    if (typeof w.windowDurationMins === 'number' && Number.isFinite(w.windowDurationMins)) {
      if (Math.abs(w.windowDurationMins - PROVIDER_QUOTA_WINDOW_MINS.SEVEN_DAY) <= PROVIDER_QUOTA_WINDOW_TOLERANCE_MINS) {
        if (sevenDay === null || w.resetsAt > sevenDay) sevenDay = w.resetsAt;
      } else if (Math.abs(w.windowDurationMins - PROVIDER_QUOTA_WINDOW_MINS.FIVE_HOUR) <= PROVIDER_QUOTA_WINDOW_TOLERANCE_MINS) {
        if (fiveHour === null || w.resetsAt > fiveHour) fiveHour = w.resetsAt;
      }
    }
  }
  if (sevenDay === null && secondary && secondary.windowDurationMins === undefined && typeof secondary.resetsAt === 'number' && secondary.resetsAt > 0) {
    sevenDay = secondary.resetsAt;
  }
  if (fiveHour === null && primary && primary.windowDurationMins === undefined && typeof primary.resetsAt === 'number' && primary.resetsAt > 0) {
    fiveHour = primary.resetsAt;
  }
  return { sevenDay, fiveHour, any };
}

function isCycleStrictlyNewer(incomingReset: number | null, existingReset: number | null): boolean {
  return incomingReset !== null
    && existingReset !== null
    && (incomingReset - existingReset) > PROVIDER_QUOTA_CYCLE_SEPARATION_SECS;
}

function isCycleStrictlyOlder(incomingReset: number | null, existingReset: number | null): boolean {
  return incomingReset !== null
    && existingReset !== null
    && (existingReset - incomingReset) > PROVIDER_QUOTA_CYCLE_SEPARATION_SECS;
}

/**
 * Decide whether an incoming structured quota snapshot may replace an existing
 * DB row's active structured quota windows.
 *
 * - Always allows replacement when the DB row has no active structured windows.
 * - Always rejects replacement when the incoming window belongs to a strictly
 *   older reset cycle (> 900s behind), regardless of sender version or flags.
 * - When `isPartialOrPruned` is true (older mixed frame with expired windows OR
 *   new daemon emitting `quotaPruned: true`), requires a strictly newer cycle
 *   (> 900s ahead) and never drops an existing active group.
 * - When `isPartialOrPruned` is false, allows same-cycle fresh live updates.
 */
export function shouldReplaceActiveQuotaSnapshot(
  existingRawMeta: unknown,
  incomingMeta: ProviderQuotaMeta | null | undefined,
  options?: { isPartialOrPruned?: boolean; nowMs?: number },
): boolean {
  const nowMs = options?.nowMs ?? Date.now();
  const isPartialOrPruned = options?.isPartialOrPruned === true;
  const existingPruned = pruneExpiredProviderQuotaMeta(coerceProviderQuotaMeta(existingRawMeta), nowMs);
  if (!existingPruned.meta) return true;
  const incomingPruned = pruneExpiredProviderQuotaMeta(incomingMeta, nowMs);
  if (!incomingPruned.meta) return false;

  const existingGroups = existingPruned.meta.groups;
  const incomingGroups = incomingPruned.meta.groups;
  if ((existingGroups && existingGroups.length > 0) || (incomingGroups && incomingGroups.length > 0)) {
    if (!existingGroups?.length || !incomingGroups?.length) return !isPartialOrPruned;
    const incomingById = new Map(incomingGroups.map((g) => [g.id, g]));
    for (const eg of existingGroups) {
      const ig = incomingById.get(eg.id);
      if (!ig) {
        if (isPartialOrPruned) return false;
        continue;
      }
      const eCycle = getWindowResetForCycleComparison(eg.primary, eg.secondary);
      const iCycle = getWindowResetForCycleComparison(ig.primary, ig.secondary);
      if (isPartialOrPruned) {
        const groupNewer = (eCycle.sevenDay !== null && iCycle.sevenDay !== null)
          ? isCycleStrictlyNewer(iCycle.sevenDay, eCycle.sevenDay)
          : (eCycle.fiveHour !== null && iCycle.fiveHour !== null)
              ? isCycleStrictlyNewer(iCycle.fiveHour, eCycle.fiveHour)
              : isCycleStrictlyNewer(iCycle.any, eCycle.any);
        if (!groupNewer) return false;
      } else {
        const groupOlder = (eCycle.sevenDay !== null && iCycle.sevenDay !== null)
          ? isCycleStrictlyOlder(iCycle.sevenDay, eCycle.sevenDay)
          : (eCycle.sevenDay === null && iCycle.sevenDay === null && eCycle.fiveHour !== null && iCycle.fiveHour !== null)
              ? isCycleStrictlyOlder(iCycle.fiveHour, eCycle.fiveHour)
              : false;
        if (groupOlder) return false;
      }
    }
    return true;
  }

  const eCycle = getWindowResetForCycleComparison(existingPruned.meta.primary, existingPruned.meta.secondary);
  const iCycle = getWindowResetForCycleComparison(incomingPruned.meta.primary, incomingPruned.meta.secondary);
  if (isPartialOrPruned) {
    if (eCycle.sevenDay !== null && iCycle.sevenDay !== null) {
      return isCycleStrictlyNewer(iCycle.sevenDay, eCycle.sevenDay);
    }
    if (eCycle.sevenDay !== null && iCycle.sevenDay === null) return false;
    if (eCycle.fiveHour !== null && iCycle.fiveHour !== null) {
      return isCycleStrictlyNewer(iCycle.fiveHour, eCycle.fiveHour);
    }
    return isCycleStrictlyNewer(iCycle.any, eCycle.any);
  }
  if (eCycle.sevenDay !== null && iCycle.sevenDay !== null) {
    return !isCycleStrictlyOlder(iCycle.sevenDay, eCycle.sevenDay);
  }
  if (eCycle.sevenDay === null && iCycle.sevenDay === null && eCycle.fiveHour !== null && iCycle.fiveHour !== null) {
    return !isCycleStrictlyOlder(iCycle.fiveHour, eCycle.fiveHour);
  }
  return true;
}

/**
 * Convenience wrapper for partially expired / pruned incoming snapshots.
 */
export function shouldReplaceActiveQuotaWithPartialSnapshot(
  existingRawMeta: unknown,
  incomingMeta: ProviderQuotaMeta | null | undefined,
  nowMs = Date.now(),
): boolean {
  return shouldReplaceActiveQuotaSnapshot(existingRawMeta, incomingMeta, {
    isPartialOrPruned: true,
    nowMs,
  });
}

/** Strip NUL bytes and unpaired UTF-16 surrogates, trim, and truncate on Unicode code-point boundaries. */
export function sanitizePgSafeQuotaText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || maxChars <= 0) return undefined;
  let clean = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        clean += value.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    clean += value[i];
  }
  const trimmed = clean.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  let end = maxChars;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  if (end <= 0) return undefined;
  const sliced = trimmed.slice(0, end).trimEnd();
  return sliced || undefined;
}

export function sanitizeProviderQuotaText(
  value: unknown,
  maxChars: number = PROVIDER_QUOTA_TEXT_MAX_CHARS,
): string | undefined {
  return sanitizePgSafeQuotaText(value, maxChars);
}

export function sanitizeProviderQuotaWindow(value: unknown): ProviderQuotaWindow | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const usedPercent = typeof raw.usedPercent === 'number' && Number.isFinite(raw.usedPercent)
    ? Math.max(0, Math.min(100, raw.usedPercent))
    : undefined;
  const windowDurationMins = typeof raw.windowDurationMins === 'number'
    && Number.isFinite(raw.windowDurationMins)
    && raw.windowDurationMins > 0
    ? raw.windowDurationMins
    : undefined;
  const resetsAt = typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0
    ? raw.resetsAt
    : undefined;
  if (usedPercent === undefined && windowDurationMins === undefined && resetsAt === undefined) return undefined;
  return {
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

export function sanitizeProviderQuotaGroup(value: unknown): ProviderQuotaGroup | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const id = sanitizePgSafeQuotaText(raw.id, PROVIDER_QUOTA_GROUP_ID_MAX_CHARS);
  if (!id) return undefined;
  const label = sanitizePgSafeQuotaText(raw.label, PROVIDER_QUOTA_GROUP_LABEL_MAX_CHARS);
  if (!label) return undefined;

  const primary = sanitizeProviderQuotaWindow(raw.primary);
  const secondary = sanitizeProviderQuotaWindow(raw.secondary);
  if (!primary && !secondary) return undefined;
  return {
    id,
    label,
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
  };
}

export function sanitizeProviderQuotaMeta(value: unknown): ProviderQuotaMeta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const primary = sanitizeProviderQuotaWindow(raw.primary);
  const secondary = sanitizeProviderQuotaWindow(raw.secondary);
  const groups = Array.isArray(raw.groups)
    ? raw.groups
      .map(sanitizeProviderQuotaGroup)
      .filter((g): g is ProviderQuotaGroup => !!g)
      .slice(0, PROVIDER_QUOTA_MAX_GROUPS)
    : undefined;
  if (!primary && !secondary && (!groups || groups.length === 0)) return undefined;
  return {
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
    ...(groups && groups.length > 0 ? { groups } : {}),
  };
}

export function coerceProviderQuotaMeta(value: unknown): ProviderQuotaMeta | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      return sanitizeProviderQuotaMeta(JSON.parse(trimmed));
    } catch {
      return undefined;
    }
  }
  return sanitizeProviderQuotaMeta(value);
}

