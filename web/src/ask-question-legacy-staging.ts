import type { AskQuestionDisposition, AskQuestionResolvedRecord } from './ask-question-dismiss.js';

export interface PendingLegacyToolResolution {
  sessionName: string;
  toolUseId: string;
  answer?: string;
  disposition: AskQuestionDisposition;
  resolvedAt?: number;
}

export type PendingLegacyToolResolutionStore = Map<string, Map<string, PendingLegacyToolResolution>>;

export interface StagedLegacyQuestionCandidate {
  toolUseId: string;
  eventId?: string;
  eventTs?: number;
}

export interface MatchedStagedLegacyResolution {
  toolUseId: string;
  eventId: string;
  staged: PendingLegacyToolResolution;
}

export const MAX_PENDING_LEGACY_TOOL_RESOLUTIONS = 512;

export function buildLegacyToolResolutionKey(sessionName: string, toolUseId: string): string {
  const s = sessionName.trim();
  const t = toolUseId.trim();
  return s && t ? `${s}\0${t}` : '';
}

export function hasEventAwareAskRecordForTool(
  records: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined,
  sessionName: string,
  toolUseId: string,
): boolean {
  if (!records) return false;
  const s = sessionName.trim();
  const t = toolUseId.trim();
  if (!s || !t) return false;
  for (const rec of records.values()) {
    if (rec.sessionName === s && rec.toolUseId === t && (rec.eventId || rec.questionEventIdHash)) {
      return true;
    }
  }
  return false;
}

export function peekLegacyToolResolution(
  store: PendingLegacyToolResolutionStore,
  scope: string | null | undefined,
  sessionName: string,
  toolUseId: string,
): PendingLegacyToolResolution | undefined {
  if (!scope) return undefined;
  const key = buildLegacyToolResolutionKey(sessionName, toolUseId);
  if (!key) return undefined;
  return store.get(scope)?.get(key);
}

export function deleteLegacyToolResolution(
  store: PendingLegacyToolResolutionStore,
  scope: string | null | undefined,
  sessionName: string,
  toolUseId: string,
): PendingLegacyToolResolution | undefined {
  if (!scope) return undefined;
  const key = buildLegacyToolResolutionKey(sessionName, toolUseId);
  if (!key) return undefined;
  const scopeMap = store.get(scope);
  if (!scopeMap) return undefined;
  const existing = scopeMap.get(key);
  if (existing) {
    scopeMap.delete(key);
    if (scopeMap.size === 0) store.delete(scope);
  }
  return existing;
}

export function stageLegacyToolResolution(
  store: PendingLegacyToolResolutionStore,
  scope: string | null | undefined,
  entry: PendingLegacyToolResolution,
  maxEntries: number = MAX_PENDING_LEGACY_TOOL_RESOLUTIONS,
): void {
  if (!scope) return;
  const key = buildLegacyToolResolutionKey(entry.sessionName, entry.toolUseId);
  if (!key) return;
  let scopeMap = store.get(scope);
  if (!scopeMap) {
    scopeMap = new Map();
    store.set(scope, scopeMap);
  }
  const prev = scopeMap.get(key);
  const mergedDisp: AskQuestionDisposition = (prev?.disposition === 'answered' || entry.disposition === 'answered')
    ? 'answered'
    : 'inline_dismissed';
  const incomingAnswer = typeof entry.answer === 'string' && entry.answer.trim().length > 0
    ? entry.answer.trim()
    : undefined;
  const mergedAnswer = incomingAnswer ?? prev?.answer;
  const mergedResolvedAt = entry.resolvedAt !== undefined && prev?.resolvedAt !== undefined
    ? Math.max(entry.resolvedAt, prev.resolvedAt)
    : (entry.resolvedAt ?? prev?.resolvedAt);
  scopeMap.delete(key);
  scopeMap.set(key, {
    sessionName: entry.sessionName.trim(),
    toolUseId: entry.toolUseId.trim(),
    ...(mergedAnswer ? { answer: mergedAnswer } : {}),
    disposition: mergedDisp,
    ...(mergedResolvedAt !== undefined ? { resolvedAt: mergedResolvedAt } : {}),
  });
  const cap = Math.max(1, Math.floor(maxEntries));
  while (scopeMap.size > cap) {
    const oldest = scopeMap.keys().next().value;
    if (oldest === undefined) break;
    scopeMap.delete(oldest);
  }
}

/**
 * Only inherit a staged tool-only resolution into an incoming dual-ID / hash
 * settlement when the two frames can be proven to belong to the same settlement
 * (exact matching `resolvedAt`, or an explicit caller-confirmed pairing).
 * A newer question's settlement (e.g. a later `dismissed`) must never inherit
 * an older staged answer or have its disposition overwritten.
 */
export function shouldInheritStagedLegacyResolution(
  staged: PendingLegacyToolResolution | undefined,
  incoming: { resolvedAt?: number; explicitlyPaired?: boolean },
): boolean {
  if (!staged) return false;
  if (incoming.explicitlyPaired) return true;
  return (
    staged.resolvedAt !== undefined
    && incoming.resolvedAt !== undefined
    && Number.isFinite(staged.resolvedAt)
    && Number.isFinite(incoming.resolvedAt)
    && staged.resolvedAt === incoming.resolvedAt
  );
}

/**
 * Match and consume a staged tool-only resolution against a single live
 * `ask.question` event only when it strictly precedes `staged.resolvedAt`,
 * no event-aware record already exists for `(sessionName, toolUseId)`, and
 * no competing candidate exists.
 */
export function matchStagedLegacyResolutionForQuestion(params: {
  store: PendingLegacyToolResolutionStore;
  scope: string | null | undefined;
  sessionName: string;
  toolUseId: string;
  eventId?: string;
  eventTs?: number;
  resolvedRecords: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined;
}): PendingLegacyToolResolution | undefined {
  const matched = matchStagedLegacyResolutionsForCandidates({
    store: params.store,
    scope: params.scope,
    sessionName: params.sessionName,
    candidates: [{
      toolUseId: params.toolUseId,
      ...(params.eventId ? { eventId: params.eventId } : {}),
      ...(params.eventTs !== undefined ? { eventTs: params.eventTs } : {}),
    }],
    resolvedRecords: params.resolvedRecords,
  });
  return matched[0]?.staged;
}

/**
 * Batch-match and consume staged tool-only resolutions against history snapshot
 * candidates before rendering cards or mutating metadata. A staged entry is
 * consumed only when EXACTLY ONE candidate for that `toolUseId` has a finite
 * `eventTs <= staged.resolvedAt` and no event-aware record already exists.
 */
export function matchStagedLegacyResolutionsForCandidates(params: {
  store: PendingLegacyToolResolutionStore;
  scope: string | null | undefined;
  sessionName: string;
  candidates: ReadonlyArray<StagedLegacyQuestionCandidate>;
  resolvedRecords: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined;
}): MatchedStagedLegacyResolution[] {
  if (!params.scope || params.candidates.length === 0) return [];
  const scopeMap = params.store.get(params.scope);
  if (!scopeMap || scopeMap.size === 0) return [];

  const byTool = new Map<string, Array<{ eventId: string; eventTs?: number }>>();
  for (const c of params.candidates) {
    const tid = c.toolUseId.trim();
    const eid = typeof c.eventId === 'string' ? c.eventId.trim() : '';
    if (!tid || !eid) continue;
    let list = byTool.get(tid);
    if (!list) {
      list = [];
      byTool.set(tid, list);
    }
    list.push({ eventId: eid, eventTs: c.eventTs });
  }

  const results: MatchedStagedLegacyResolution[] = [];
  for (const [tid, list] of byTool.entries()) {
    const staged = peekLegacyToolResolution(params.store, params.scope, params.sessionName, tid);
    if (!staged || staged.resolvedAt === undefined || !Number.isFinite(staged.resolvedAt)) continue;
    if (hasEventAwareAskRecordForTool(params.resolvedRecords, params.sessionName, tid)) continue;
    const preceding = list.filter((c) => (
      c.eventTs !== undefined
      && Number.isFinite(c.eventTs)
      && c.eventTs <= staged.resolvedAt!
    ));
    // Require exact unique preceding candidate; never guess when 0 or >1 match.
    if (preceding.length !== 1) continue;
    const consumed = deleteLegacyToolResolution(params.store, params.scope, params.sessionName, tid);
    if (consumed) {
      results.push({ toolUseId: tid, eventId: preceding[0]!.eventId, staged: consumed });
    }
  }
  return results;
}
