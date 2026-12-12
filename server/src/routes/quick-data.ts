import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import {
  getQuickDataSnapshot,
  upsertQuickData,
  upsertQuickDataConditional,
} from '../db/queries.js';
import {
  QUICK_DATA_CUSTOM_LIST_MAX,
  QUICK_DATA_ENTRY_MAX_LENGTH,
  QUICK_DATA_HISTORY_MAX,
  isSyncableQuickDataEntry,
} from '../../../shared/quick-data.js';
import { globalTaskHub } from '../services/global-task-hub.js';

export const quickDataRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

quickDataRoutes.use('/*', requireAuth());

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidTimestampValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value) && value >= 0;
}

function stripDroppedOverlongTimestampKeys(
  rawMap: unknown,
  droppedKeys: ReadonlySet<string>,
): unknown {
  if (!isPlainRecord(rawMap) || droppedKeys.size === 0) return rawMap;
  const cleaned = new Map<string, unknown>();
  for (const [key, value] of Object.entries(rawMap)) {
    if (droppedKeys.has(key) && isValidTimestampValue(value)) {
      continue;
    }
    cleaned.set(key, value);
  }
  return Object.fromEntries(cleaned);
}

function filterOverlongHistoryEntries(rawEntries: unknown): { entries: unknown; dropped: Set<string> } {
  const dropped = new Set<string>();
  // Keep raw arrays already exceeding the 200-item limit intact so schema validation rejects them with 400.
  if (!Array.isArray(rawEntries) || rawEntries.length > QUICK_DATA_HISTORY_MAX) {
    return { entries: rawEntries, dropped };
  }
  const filtered: unknown[] = [];
  for (const item of rawEntries) {
    if (typeof item === 'string' && !isSyncableQuickDataEntry(item)) {
      dropped.add(item);
      continue;
    }
    filtered.push(item);
  }
  return { entries: filtered, dropped };
}

/**
 * Strip >500 UTF-16-code-unit history entries (and their matching valid timestamp keys)
 * before schema validation when the raw array is within the 200-item ceiling, so older
 * clients sending a single long message still sync the rest of the snapshot. Over-limit
 * arrays (>200), non-string entries, orphan/invalid timestamps, and oversized
 * commands/phrases remain rejected with HTTP 400.
 */
function sanitizeIncomingQuickData(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const out = new Map<string, unknown>(Object.entries(raw));

  const globalResult = filterOverlongHistoryEntries(out.get('history'));
  if (globalResult.dropped.size > 0) {
    out.set('history', globalResult.entries);
  }

  const droppedBySession = new Map<string, Set<string>>();
  const rawSessionHistory = out.get('sessionHistory');
  if (isPlainRecord(rawSessionHistory)) {
    const cleanedSessions = new Map<string, unknown>();
    for (const [session, rawEntries] of Object.entries(rawSessionHistory)) {
      const sessionResult = filterOverlongHistoryEntries(rawEntries);
      if (sessionResult.dropped.size > 0) droppedBySession.set(session, sessionResult.dropped);
      cleanedSessions.set(session, sessionResult.entries);
    }
    out.set('sessionHistory', Object.fromEntries(cleanedSessions));
  }

  if (out.has('historyTimestamps')) {
    out.set('historyTimestamps', stripDroppedOverlongTimestampKeys(out.get('historyTimestamps'), globalResult.dropped));
  }

  const rawSessionTs = out.get('sessionHistoryTimestamps');
  if (isPlainRecord(rawSessionTs)) {
    const cleanedSessionTs = new Map<string, unknown>();
    for (const [session, rawMap] of Object.entries(rawSessionTs)) {
      const droppedSet = droppedBySession.get(session) ?? new Set<string>();
      cleanedSessionTs.set(session, stripDroppedOverlongTimestampKeys(rawMap, droppedSet));
    }
    out.set('sessionHistoryTimestamps', Object.fromEntries(cleanedSessionTs));
  }

  return Object.fromEntries(out);
}

function parseSessionHistory(raw: unknown, ctx: z.RefinementCtx): Record<string, string[]> {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected sessionHistory object' });
    return z.NEVER;
  }
  const map = new Map<string, string[]>();
  for (const [session, entries] of Object.entries(raw)) {
    if (!Array.isArray(entries) || entries.length > QUICK_DATA_HISTORY_MAX) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid sessionHistory list for ${session}` });
      return z.NEVER;
    }
    for (const item of entries) {
      if (typeof item !== 'string' || item.length > QUICK_DATA_ENTRY_MAX_LENGTH) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid sessionHistory entry in ${session}` });
        return z.NEVER;
      }
    }
    map.set(session, entries as string[]);
  }
  return Object.fromEntries(map);
}

function validateTimestampMap(raw: unknown, ctx: z.RefinementCtx): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected timestamp map object' });
    return z.NEVER;
  }
  const map = new Map<string, number>();
  for (const [key, value] of Object.entries(raw)) {
    if (key.length > QUICK_DATA_ENTRY_MAX_LENGTH) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Timestamp key exceeds 500 characters' });
      return z.NEVER;
    }
    if (!isValidTimestampValue(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid history timestamp' });
      return z.NEVER;
    }
    map.set(key, value);
  }
  return Object.fromEntries(map);
}

function validateSessionTimestampMaps(
  raw: unknown,
  ctx: z.RefinementCtx,
): Record<string, Record<string, number>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected sessionHistoryTimestamps object' });
    return z.NEVER;
  }
  const outer = new Map<string, Record<string, number>>();
  for (const [session, rawMap] of Object.entries(raw)) {
    const validated = validateTimestampMap(rawMap, ctx);
    if (validated === (z.NEVER as unknown)) return z.NEVER;
    if (validated) outer.set(session, validated);
  }
  return Object.fromEntries(outer);
}

// Custom prototype-safe transforms avoid Zod v4 `z.record()` assigning into `{}`
// via `obj[key] = ...`, which silently drops `__proto__` own keys.
const quickDataSchema = z.object({
  history: z.array(z.string().max(QUICK_DATA_ENTRY_MAX_LENGTH)).max(QUICK_DATA_HISTORY_MAX),
  sessionHistory: z.unknown().optional().transform((val, ctx) => parseSessionHistory(val, ctx)),
  historyTimestamps: z.unknown().optional().transform((val, ctx) => validateTimestampMap(val, ctx)),
  sessionHistoryTimestamps: z.unknown().optional().transform((val, ctx) => validateSessionTimestampMaps(val, ctx)),
  commands: z.array(z.string().max(QUICK_DATA_ENTRY_MAX_LENGTH)).max(QUICK_DATA_CUSTOM_LIST_MAX),
  phrases: z.array(z.string().max(QUICK_DATA_ENTRY_MAX_LENGTH)).max(QUICK_DATA_CUSTOM_LIST_MAX),
});

function pruneHistoryTimestamps(
  entries: readonly string[],
  rawMap: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!rawMap) return undefined;
  const entrySet = new Set(entries);
  const pruned = new Map<string, number>();
  for (const [key, value] of Object.entries(rawMap)) {
    if (entrySet.has(key)) pruned.set(key, value);
  }
  return pruned.size > 0 ? Object.fromEntries(pruned) : undefined;
}

function pruneSessionHistoryTimestamps(
  sessionHistory: Record<string, string[]>,
  rawMaps: Record<string, Record<string, number>> | undefined,
): Record<string, Record<string, number>> | undefined {
  if (!rawMaps) return undefined;
  const pruned = new Map<string, Record<string, number>>();
  for (const [session, map] of Object.entries(rawMaps)) {
    if (!Object.hasOwn(sessionHistory, session)) continue;
    const entries = sessionHistory[session];
    if (!entries || entries.length === 0) continue;
    const cleaned = pruneHistoryTimestamps(entries, map);
    if (cleaned) pruned.set(session, cleaned);
  }
  return pruned.size > 0 ? Object.fromEntries(pruned) : undefined;
}

/** GET /api/quick-data — load user's quick data and CAS version token */
quickDataRoutes.get('/', async (c) => {
  const userId = c.get('userId' as never) as string;
  const snapshot = await getQuickDataSnapshot(c.env.DB, userId);
  return c.json({ data: snapshot.data, version: snapshot.version });
});

/** PUT /api/quick-data — replace the user's quick data snapshot (with optional CAS version check) */
quickDataRoutes.put('/', async (c) => {
  const userId = c.get('userId' as never) as string;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  let dataCandidate: unknown = body;
  let expectedVersion: string | undefined;
  if (isPlainRecord(body) && 'data' in body) {
    dataCandidate = body.data;
    if (body.expectedVersion !== undefined) {
      const ver = z.string().min(1).max(128).safeParse(body.expectedVersion);
      if (!ver.success) {
        return c.json({ error: 'invalid_data', detail: ver.error.flatten() }, 400);
      }
      expectedVersion = ver.data;
    }
  }

  const parsed = quickDataSchema.safeParse(sanitizeIncomingQuickData(dataCandidate));
  if (!parsed.success) {
    return c.json({ error: 'invalid_data', detail: parsed.error.flatten() }, 400);
  }

  const historyTimestamps = pruneHistoryTimestamps(parsed.data.history, parsed.data.historyTimestamps);
  const sessionHistoryTimestamps = pruneSessionHistoryTimestamps(
    parsed.data.sessionHistory,
    parsed.data.sessionHistoryTimestamps,
  );

  const next = {
    history: parsed.data.history,
    sessionHistory: parsed.data.sessionHistory,
    ...(historyTimestamps ? { historyTimestamps } : {}),
    ...(sessionHistoryTimestamps ? { sessionHistoryTimestamps } : {}),
    commands: parsed.data.commands,
    phrases: parsed.data.phrases,
  };

  if (expectedVersion !== undefined) {
    const result = await upsertQuickDataConditional(c.env.DB, userId, next, expectedVersion);
    if (!result.ok) {
      return c.json(
        { error: 'version_conflict', data: result.current.data, version: result.current.version },
        409,
      );
    }
    void globalTaskHub.notifyQuickDataUpdated(c.env.DB, userId, result.version).catch(() => {});
    return c.json({ ok: true, version: result.version });
  }

  const upsertResult = (await upsertQuickData(c.env.DB, userId, next)) as { version?: string } | void;
  const version = upsertResult && typeof upsertResult === 'object' && typeof upsertResult.version === 'string'
    ? upsertResult.version
    : undefined;
  void globalTaskHub.notifyQuickDataUpdated(c.env.DB, userId, version).catch(() => {});
  return version ? c.json({ ok: true, version }) : c.json({ ok: true });
});
