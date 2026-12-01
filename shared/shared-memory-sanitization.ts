import { redactSensitiveText } from './redact-secrets.js';

function stripPostgresNulBytes(value: string): string {
  return value.includes('\u0000') ? value.replace(/\u0000/g, '\uFFFD') : value;
}

const PINNED_SECTION_HEADINGS = ['User-Pinned Notes'] as const;

/**
 * Strip `## User-Pinned Notes` sections from markdown/plain summaries so
 * user-private pinned instructions never leak into shared/non-personal projections.
 */
export function stripPinnedNotesSectionShared(summary: string): string {
  if (!summary) return summary;
  const headingPattern = PINNED_SECTION_HEADINGS
    .map((heading) => heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const sectionRe = new RegExp(
    `(?:^|\\r?\\n)#{1,6}\\s*(?:${headingPattern})\\s*\\r?\\n[\\s\\S]*?(?=\\r?\\n#{1,6}\\s|$)`,
    'gi',
  );
  return summary.replace(sectionRe, '').replace(/\n{3,}/g, '\n\n').trim();
}

export const SHARED_PROJECTION_CONTENT_WHITELIST = new Set<string>([
  'trigger',
  'targetKind',
  'sessionName',
  'primaryContextBackend',
  'primaryContextModel',
  'backupContextBackend',
  'backupContextModel',
  'compressionModel',
  'compressionBackend',
  'compressionUsedBackup',
  'compressionFromSdk',
  'eventCount',
  'hadPreviousSummary',
  'candidateKinds',
  'count',
  'durableSignals',
  'source',
  'text',
  'summary',
  'tags',
  'origin',
  'manual',
  'createdByUserId',
  'updatedByUserId',
  'batchSummaryCount',
  'highSignalEventCount',
  'targetTokens',
]);

const STRING_FIELDS = new Set<string>([
  'trigger',
  'targetKind',
  'sessionName',
  'primaryContextBackend',
  'primaryContextModel',
  'backupContextBackend',
  'backupContextModel',
  'compressionModel',
  'compressionBackend',
  'source',
  'text',
  'summary',
  'origin',
  'createdByUserId',
  'updatedByUserId',
]);

const TEXT_SANITIZE_FIELDS = new Set<string>(['summary', 'text', 'source', 'trigger']);

const NUMBER_FIELDS = new Set<string>([
  'eventCount',
  'count',
  'batchSummaryCount',
  'highSignalEventCount',
  'targetTokens',
]);

const BOOLEAN_FIELDS = new Set<string>([
  'compressionUsedBackup',
  'compressionFromSdk',
  'hadPreviousSummary',
  'manual',
]);

const STRING_ARRAY_FIELDS = new Set<string>(['candidateKinds', 'tags']);

export interface SharedTextSanitizerOptions {
  /** Additional text redaction pass (e.g. secret redaction on the daemon). */
  sanitizeText?: (value: string) => string;
}

export function sanitizeSharedText(value: string, options: SharedTextSanitizerOptions = {}): string {
  const cleanNul = stripPostgresNulBytes(value);
  const withoutPinned = stripPinnedNotesSectionShared(cleanNul);
  const baselineRedacted = redactSensitiveText(withoutPinned);
  return options.sanitizeText ? options.sanitizeText(baselineRedacted) : baselineRedacted;
}

function sanitizeStringArray(value: unknown, options: SharedTextSanitizerOptions): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeSharedText(item, options).trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function sanitizeDurableSignals(
  value: unknown,
  options: SharedTextSanitizerOptions,
): Record<string, string[]> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  // Never emit `preferences` or unknown keys from durableSignals into non-personal shared projections.
  const decisions = sanitizeStringArray(raw.decisions, options) ?? [];
  const constraints = sanitizeStringArray(raw.constraints, options) ?? [];
  return {
    decisions,
    constraints,
  };
}

/**
 * Shared field-level whitelist, strict runtime type check, and nested payload
 * sanitization for non-personal (`project_shared`/`workspace_shared`/`org_shared`)
 * projections on BOTH the daemon replication outbound boundary and server ingestion.
 */
export function sanitizeNonPersonalContentObject(
  content: unknown,
  options: SharedTextSanitizerOptions = {},
): Record<string, unknown> {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(content as Record<string, unknown>)) {
    if (!SHARED_PROJECTION_CONTENT_WHITELIST.has(key)) continue;

    if (STRING_FIELDS.has(key)) {
      if (typeof value !== 'string') continue;
      out[key] = TEXT_SANITIZE_FIELDS.has(key)
        ? sanitizeSharedText(value, options)
        : stripPostgresNulBytes(value);
      continue;
    }

    if (NUMBER_FIELDS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        out[key] = value;
      }
      continue;
    }

    if (BOOLEAN_FIELDS.has(key)) {
      if (typeof value === 'boolean') {
        out[key] = value;
      }
      continue;
    }

    if (STRING_ARRAY_FIELDS.has(key)) {
      const cleanArr = sanitizeStringArray(value, options);
      if (cleanArr !== undefined) {
        out[key] = cleanArr;
      }
      continue;
    }

    if (key === 'durableSignals') {
      const cleanSignals = sanitizeDurableSignals(value, options);
      if (cleanSignals !== undefined) {
        out[key] = cleanSignals;
      }
    }
  }
  return out;
}
