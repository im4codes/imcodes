import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SCOPE_LIST,
  renderSessionIdentityProfiles,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  type SessionIdentityProfile,
} from '../../shared/session-identity.js';
import type { CloudDocIdentityAuthorizationTarget } from '../../shared/cloud-docs.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import { incrementCounter } from '../util/metrics.js';
import logger from '../util/logger.js';
import {
  CLOUD_DOC_ID_ATTR_RE,
  extractCloudDocIdsFromText,
  getLocalSessionIdentityProfilesByKeys,
  listLocalSessionIdentityMetadata,
  PROTECTED_CLOUD_DOC_SECTION_HEADING_RE,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfileQuiet,
  splitCloudDocXmlBlocks,
  stripProtectedCloudDocsFromUserIdentity,
  withLocalSessionIdentityReadSnapshot,
  type SessionIdentityProfileKey,
  type SessionIdentityProfileMeta,
} from './session-identity-local-store.js';
import {
  createSharedMemoryAclSignal,
  getCrossProcessAclEpochToken,
  getSharedMemoryAclEpoch,
  onSharedMemoryAclInvalidated,
  type AclEpochSelector,
} from './shared-context-acl-state.js';
import type { CanonicalRuntimeAuthorityAdapter } from './shared-machine-authority-context.js';

export interface ProtectedCloudDocEntry {
  docId: string;
  docIds: string[];
  text: string;
  sectionHeading?: string;
}

export interface ProtectedUserIdentityOverlay {
  content: string;
  entries?: ReadonlyArray<ProtectedCloudDocEntry>;
  /** Server global ACL epoch at the time this overlay was generated. */
  aclEpoch?: number;
  /** Optional server revision/timestamp watermark for stale-push rejection across scoped invalidations. */
  serverRevision?: number;
  serverUpdatedAt?: number;
  /** Optional explicit scoped selector attached to this overlay. */
  aclSelector?: AclEpochSelector;
  authorizedSessionNames?: ReadonlySet<string> | null;
  filter?: (session: IdentitySessionRef) => boolean;
}

export interface IdentityAuthorizationSnapshot {
  aclEpoch: number;
  scopedAclEpoch: number;
  selector?: AclEpochSelector;
  globalInvalidationSeq: number;
  scopedInvalidationSeq: number;
  overlayGeneration: number;
  crossProcessToken: string;
}

interface ActiveProtectedOverlay {
  content: string;
  entries: ProtectedCloudDocEntry[];
  candidateDocIds: string[];
  aclEpoch: number;
  globalInvalidationSeq: number;
  acceptedAtScopedSeq: number;
  serverRevision?: number;
  serverUpdatedAt?: number;
  aclSelector?: AclEpochSelector;
  crossProcessToken: string;
  authorizedSessionNames?: ReadonlySet<string> | null;
  filter?: (session: IdentitySessionRef) => boolean;
}

interface ScopedInvalidationRecord {
  seq: number;
  selector: AclEpochSelector;
  watermark?: {
    revision: number;
    updatedAt: number;
    globalEpoch: number;
  };
}

let liveProtectedUserIdentityOverlay: ActiveProtectedOverlay | null = null;
let liveProtectedOverlayGeneration = 0;
let globalInvalidationSeq = 0;
let scopedInvalidationSeq = 0;
let lastKnownGlobalServerAclEpoch = 0;
let lastAcceptedPushWatermark: { revision: number; updatedAt: number; globalEpoch: number } | null = null;
let invalidatedPushWatermark: { revision: number; updatedAt: number; globalEpoch: number } | null = null;
const MAX_SCOPED_INVALIDATION_RECORDS = 128;
const scopedInvalidations: ScopedInvalidationRecord[] = [];

function normalizeSelector(selector?: AclEpochSelector): AclEpochSelector | undefined {
  if (!selector) return undefined;
  const actorUserId = selector.actorUserId?.trim() || undefined;
  const scope = selector.scope?.trim() || undefined;
  const enterpriseId = selector.enterpriseId?.trim() || undefined;
  if (!actorUserId && !scope && !enterpriseId) return undefined;
  return {
    ...(actorUserId ? { actorUserId } : {}),
    ...(scope ? { scope } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
  };
}

function selectorsOverlap(a?: AclEpochSelector, b?: AclEpochSelector): boolean {
  const normA = normalizeSelector(a);
  const normB = normalizeSelector(b);
  if (!normA || !normB) return true;
  if (normA.actorUserId && normB.actorUserId && normA.actorUserId !== normB.actorUserId) {
    return false;
  }
  if (normA.enterpriseId && normB.enterpriseId && normA.enterpriseId !== normB.enterpriseId) {
    return false;
  }
  if (normA.scope && normB.scope && normA.scope !== normB.scope) {
    return false;
  }
  return true;
}

export function getLiveProtectedOverlayGeneration(): number {
  return liveProtectedOverlayGeneration;
}

export function getAclInvalidationSeq(): number {
  return globalInvalidationSeq + scopedInvalidationSeq;
}

export function getGlobalAclInvalidationSeq(): number {
  return globalInvalidationSeq;
}

export function getScopedAclInvalidationSeq(): number {
  return scopedInvalidationSeq;
}

export function getLastKnownEffectiveAclEpoch(): number {
  return lastKnownGlobalServerAclEpoch;
}

export function getInvalidatedPushWatermark(): { revision: number; updatedAt: number; globalEpoch: number } | null {
  return invalidatedPushWatermark ? { ...invalidatedPushWatermark } : null;
}

const handleAclInvalidated = (epoch: number, selector?: AclEpochSelector) => {
  const normSelector = normalizeSelector(selector);
  shareKeyHashCache.clear();
  if (!normSelector) {
    // Global invalidation: advances global server epoch tracking and clears whole overlay.
    globalInvalidationSeq += 1;
    const globalEpochNow = getSharedMemoryAclEpoch();
    const numericEpoch = typeof epoch === 'number' && Number.isFinite(epoch)
      ? Math.max(globalEpochNow, Math.trunc(epoch))
      : globalEpochNow;
    if (numericEpoch > lastKnownGlobalServerAclEpoch) {
      lastKnownGlobalServerAclEpoch = numericEpoch;
    }
    if (lastAcceptedPushWatermark) {
      invalidatedPushWatermark = { ...lastAcceptedPushWatermark };
    }
    setLiveProtectedUserIdentityOverlay(null);
    return;
  }

  // Scoped invalidation: NEVER corrupt global server epoch; track scoped local invalidation separately.
  scopedInvalidationSeq += 1;
  const watermark = lastAcceptedPushWatermark ? { ...lastAcceptedPushWatermark } : undefined;
  if (watermark) {
    invalidatedPushWatermark = watermark;
  }
  scopedInvalidations.push({
    seq: scopedInvalidationSeq,
    selector: normSelector,
    ...(watermark ? { watermark } : {}),
  });
  if (scopedInvalidations.length > MAX_SCOPED_INVALIDATION_RECORDS) {
    scopedInvalidations.splice(0, scopedInvalidations.length - MAX_SCOPED_INVALIDATION_RECORDS);
  }
  if (liveProtectedUserIdentityOverlay?.aclSelector && selectorsOverlap(liveProtectedUserIdentityOverlay.aclSelector, normSelector)) {
    setLiveProtectedUserIdentityOverlay(null);
  }
};

function ensureAclInvalidationSubscription(): void {
  // Re-add the same function ref idempotently so test resets of aclState never leave the resolver unsubscribed.
  onSharedMemoryAclInvalidated(handleAclInvalidated);
}

ensureAclInvalidationSubscription();

const INDENTED_CONTINUATION_RE = /^[ \t]+\S/;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+\S/;
const ORG_BOUNDARY_RE = /^<\/(?:enterprise_identity|department_identity|user)\b|^<!--\s*imcodes-org-identity:end\s*-->/i;

/**
 * Strict parser extracting ONLY document-ID-bound protected entries (`docIds.length > 0`).
 * Untagged prose/lines lacking an explicit CloudDoc ID are omitted (fail closed).
 */
export function extractProtectedCloudDocEntries(rawContent: string): ProtectedCloudDocEntry[] {
  const normalized = rawContent.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const entries: ProtectedCloudDocEntry[] = [];
  for (const part of splitCloudDocXmlBlocks(normalized)) {
    if (part.kind === 'xml') {
      const trimmed = part.block.trim();
      if (!trimmed) continue;
      const openEnd = trimmed.indexOf('>');
      const attrs = openEnd >= 0 ? trimmed.slice(0, openEnd + 1) : '';
      const attrId = CLOUD_DOC_ID_ATTR_RE.exec(attrs)?.[1]?.trim() ?? '';
      const tokenIds = extractCloudDocIdsFromText(trimmed);
      const docIds = [...new Set([attrId, ...tokenIds].filter(Boolean))];
      if (docIds.length === 0) continue;
      entries.push({
        docId: docIds[0]!,
        docIds,
        text: trimmed,
      });
      continue;
    }

    const lines = part.text.split('\n');
    let currentHeading: string | undefined;
    let activeEntry: { docIds: string[]; lines: string[]; sectionHeading?: string } | null = null;

    const flushActiveEntry = () => {
      if (!activeEntry) return;
      const text = activeEntry.lines.join('\n').trim();
      if (text && activeEntry.docIds.length > 0) {
        entries.push({
          docId: activeEntry.docIds[0]!,
          docIds: activeEntry.docIds,
          text,
          ...(activeEntry.sectionHeading ? { sectionHeading: activeEntry.sectionHeading } : {}),
        });
      }
      activeEntry = null;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (PROTECTED_CLOUD_DOC_SECTION_HEADING_RE.test(trimmed)) {
        flushActiveEntry();
        currentHeading = line;
        continue;
      }
      if (ORG_BOUNDARY_RE.test(trimmed) || MARKDOWN_HEADING_RE.test(trimmed)) {
        flushActiveEntry();
        currentHeading = undefined;
        continue;
      }
      const lineDocIds = [...new Set(extractCloudDocIdsFromText(line))];
      if (lineDocIds.length > 0) {
        flushActiveEntry();
        activeEntry = {
          docIds: lineDocIds,
          lines: [line],
          ...(currentHeading ? { sectionHeading: currentHeading } : {}),
        };
        continue;
      }
      if (activeEntry && INDENTED_CONTINUATION_RE.test(line)) {
        activeEntry.lines.push(line);
        continue;
      }
      flushActiveEntry();
    }
    flushActiveEntry();
  }

  return entries;
}

export function renderProtectedCloudDocEntries(entries: readonly ProtectedCloudDocEntry[]): string {
  if (entries.length === 0) return '';
  const xmlBlocks: string[] = [];
  const textGroups: Array<{ heading?: string; items: string[] }> = [];
  for (const entry of entries) {
    const trimmed = entry.text.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase().startsWith('<imcodes-cloud-doc-context')) {
      xmlBlocks.push(trimmed);
      continue;
    }
    const lastGroup = textGroups.at(-1);
    if (lastGroup && lastGroup.heading === entry.sectionHeading) {
      lastGroup.items.push(trimmed);
    } else {
      textGroups.push({ heading: entry.sectionHeading, items: [trimmed] });
    }
  }
  const chunks: string[] = [];
  for (const group of textGroups) {
    if (group.items.length === 0) continue;
    if (group.heading) {
      chunks.push(`${group.heading}\n${group.items.join('\n')}`);
    } else {
      chunks.push(group.items.join('\n'));
    }
  }
  for (const block of xmlBlocks) {
    chunks.push(block);
  }
  return chunks.join('\n\n').trim();
}

export function filterProtectedEntriesByAuthorizedDocs(
  entries: readonly ProtectedCloudDocEntry[],
  authorizedDocIds: ReadonlySet<string>,
): ProtectedCloudDocEntry[] {
  if (entries.length === 0 || authorizedDocIds.size === 0) return [];
  return entries.filter((entry) => entry.docIds.length > 0 && entry.docIds.every((id) => authorizedDocIds.has(id)));
}

export function filterProtectedOverlayByAuthorizedDocs(
  overlayOrEntries: string | readonly ProtectedCloudDocEntry[],
  authorizedDocIds: ReadonlySet<string>,
): string {
  const entries = typeof overlayOrEntries === 'string'
    ? extractProtectedCloudDocEntries(overlayOrEntries)
    : overlayOrEntries;
  return renderProtectedCloudDocEntries(filterProtectedEntriesByAuthorizedDocs(entries, authorizedDocIds));
}

function normalizeProtectedEntriesInput(overlay: ProtectedUserIdentityOverlay): ProtectedCloudDocEntry[] {
  if (Array.isArray(overlay.entries) && overlay.entries.length > 0) {
    const valid: ProtectedCloudDocEntry[] = [];
    for (const entry of overlay.entries) {
      if (!entry || typeof entry.text !== 'string') continue;
      const text = entry.text.trim();
      const rawDocIds: unknown[] = Array.isArray(entry.docIds) && entry.docIds.length > 0 ? entry.docIds : [entry.docId];
      const docIds: string[] = [...new Set(
        rawDocIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim()),
      )];
      if (!text || docIds.length === 0) continue;
      valid.push({
        docId: docIds[0]!,
        docIds,
        text,
        ...(entry.sectionHeading ? { sectionHeading: entry.sectionHeading } : {}),
      });
    }
    if (valid.length > 0) return valid;
  }
  return extractProtectedCloudDocEntries(overlay.content);
}

export function setLiveProtectedUserIdentityOverlay(overlay: ProtectedUserIdentityOverlay | null): void {
  ensureAclInvalidationSubscription();
  liveProtectedOverlayGeneration += 1;
  shareKeyHashCache.clear();
  if (!overlay || (!overlay.authorizedSessionNames && !overlay.filter)) {
    liveProtectedUserIdentityOverlay = null;
    return;
  }
  const entries = normalizeProtectedEntriesInput(overlay);
  const candidateDocIds = [...new Set(entries.flatMap((entry) => entry.docIds))];
  if (entries.length === 0 || candidateDocIds.length === 0) {
    liveProtectedUserIdentityOverlay = null;
    return;
  }
  const effectiveAclEpoch = typeof overlay.aclEpoch === 'number' && Number.isFinite(overlay.aclEpoch)
    ? Math.trunc(overlay.aclEpoch)
    : getSharedMemoryAclEpoch();
  if (typeof overlay.serverRevision === 'number' && typeof overlay.serverUpdatedAt === 'number') {
    lastAcceptedPushWatermark = {
      revision: overlay.serverRevision,
      updatedAt: overlay.serverUpdatedAt,
      globalEpoch: effectiveAclEpoch,
    };
  }
  const aclSelector = normalizeSelector(overlay.aclSelector);
  liveProtectedUserIdentityOverlay = {
    content: renderProtectedCloudDocEntries(entries),
    entries,
    candidateDocIds,
    aclEpoch: effectiveAclEpoch,
    globalInvalidationSeq,
    acceptedAtScopedSeq: scopedInvalidationSeq,
    ...(overlay.serverRevision !== undefined ? { serverRevision: overlay.serverRevision } : {}),
    ...(overlay.serverUpdatedAt !== undefined ? { serverUpdatedAt: overlay.serverUpdatedAt } : {}),
    ...(aclSelector ? { aclSelector } : {}),
    crossProcessToken: getCrossProcessAclEpochToken(aclSelector),
    authorizedSessionNames: overlay.authorizedSessionNames,
    filter: overlay.filter,
  };
}

export function getLiveProtectedUserIdentityOverlay(): ActiveProtectedOverlay | null {
  ensureAclInvalidationSubscription();
  if (!liveProtectedUserIdentityOverlay) return null;
  const globalEpochNow = getSharedMemoryAclEpoch();
  if (
    liveProtectedUserIdentityOverlay.aclEpoch < globalEpochNow
    || liveProtectedUserIdentityOverlay.globalInvalidationSeq !== globalInvalidationSeq
    || liveProtectedUserIdentityOverlay.crossProcessToken !== getCrossProcessAclEpochToken(liveProtectedUserIdentityOverlay.aclSelector)
  ) {
    liveProtectedUserIdentityOverlay = null;
    shareKeyHashCache.clear();
    return null;
  }
  return liveProtectedUserIdentityOverlay;
}

function isOverlayValidForSelector(overlay: ActiveProtectedOverlay, selector?: AclEpochSelector): boolean {
  const normSel = normalizeSelector(selector);
  for (let i = scopedInvalidations.length - 1; i >= 0; i -= 1) {
    const rec = scopedInvalidations[i]!;
    if (rec.seq <= overlay.acceptedAtScopedSeq) break;
    // Unscoped session selectors conservatively drop until overlay refreshes; disjoint selectors preserve permissions.
    if (!normSel || selectorsOverlap(normSel, rec.selector)) {
      return false;
    }
  }
  return true;
}

export function captureIdentityAuthorizationSnapshot(selector?: AclEpochSelector): IdentityAuthorizationSnapshot {
  ensureAclInvalidationSubscription();
  const normSel = normalizeSelector(selector);
  return {
    aclEpoch: getSharedMemoryAclEpoch(),
    scopedAclEpoch: normSel ? getSharedMemoryAclEpoch(normSel) : 0,
    ...(normSel ? { selector: normSel } : {}),
    globalInvalidationSeq,
    scopedInvalidationSeq,
    overlayGeneration: liveProtectedOverlayGeneration,
    crossProcessToken: getCrossProcessAclEpochToken(normSel),
  };
}

export function isIdentityAuthorizationSnapshotCurrent(snapshot: IdentityAuthorizationSnapshot): boolean {
  const globalEpochNow = getSharedMemoryAclEpoch();
  if (
    globalEpochNow !== snapshot.aclEpoch
    || globalInvalidationSeq !== snapshot.globalInvalidationSeq
    || liveProtectedOverlayGeneration !== snapshot.overlayGeneration
    || getCrossProcessAclEpochToken(snapshot.selector) !== snapshot.crossProcessToken
  ) {
    return false;
  }
  if (snapshot.selector) {
    if (getSharedMemoryAclEpoch(snapshot.selector) !== snapshot.scopedAclEpoch) {
      return false;
    }
    for (let i = scopedInvalidations.length - 1; i >= 0; i -= 1) {
      const rec = scopedInvalidations[i]!;
      if (rec.seq <= snapshot.scopedInvalidationSeq) break;
      if (selectorsOverlap(snapshot.selector, rec.selector)) {
        return false;
      }
    }
    return true;
  }
  return scopedInvalidationSeq === snapshot.scopedInvalidationSeq;
}

/**
 * Final-boundary enforcement helper: when snapshot is stale/revoked, falls back directly to
 * `plainPrompt` without re-parsing combined identity text.
 */
export function enforceCurrentAuthorizationOnPrompt(
  promptOrResolved: string | { prompt?: string; plainPrompt?: string } | undefined,
  snapshot: IdentityAuthorizationSnapshot,
  plainFallback?: string,
): string | undefined {
  if (!promptOrResolved) return undefined;
  const prompt = typeof promptOrResolved === 'string' ? promptOrResolved : promptOrResolved.prompt;
  if (!prompt) return undefined;
  if (isIdentityAuthorizationSnapshotCurrent(snapshot)) return prompt;
  if (typeof promptOrResolved !== 'string') {
    const clean = promptOrResolved.plainPrompt?.trim();
    return clean && clean.length > 0 ? clean : undefined;
  }
  if (plainFallback !== undefined) {
    const clean = plainFallback.trim();
    return clean.length > 0 ? clean : undefined;
  }
  const clean = stripProtectedCloudDocsFromUserIdentity(prompt).stripped.trim();
  return clean.length > 0 ? clean : undefined;
}

/**
 * The ONE place a session's effective identity prompt is derived.
 */
export interface IdentitySessionRef {
  name: string;
  projectName?: string;
  contextNamespace?: { projectId?: unknown; enterpriseId?: unknown } | null;
  pairTaskId?: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  state?: string;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}

export interface IdentityDriftSessionRef extends IdentitySessionRef {
  appliedIdentityHash?: string;
}

export interface ResolvedIdentity {
  /** The rendered contract, or undefined when no profile applies. */
  prompt: string | undefined;
  /** Digest of `prompt` (identityPromptHash); undefined with no prompt. This is all a session record keeps of it. */
  hash: string | undefined;
}

export interface ResolvedIdentityDetails extends ResolvedIdentity {
  plainPrompt: string | undefined;
  plainHash: string | undefined;
  protectedParts: ReadonlyArray<ProtectedCloudDocEntry>;
}

export interface IdentityPersistDeps {
  putProfile?: typeof putLocalSessionIdentityProfile;
  removeProfile?: typeof removeLocalSessionIdentityProfileQuiet;
  boundServerId?: () => Promise<string | undefined>;
}

export interface SessionProtectedIdentityAuthorization {
  authorized: boolean;
  allowedDocIds: ReadonlySet<string>;
}

export interface IdentityResolverDeps {
  listProfiles?: () => Promise<readonly SessionIdentityProfile[]>;
  listMetadata?: () => Promise<readonly SessionIdentityProfileMeta[]>;
  getProfilesByKeys?: (keys: readonly SessionIdentityProfileKey[]) => Promise<readonly SessionIdentityProfile[]>;
  /** This daemon's bound serverId (the SESSION-scope key is `<serverId>:<sessionName>`). */
  boundServerId?: () => Promise<string | undefined>;
  pairTaskIdForSession?: (sessionName: string) => string | undefined;
  /** Optional test/override batch authorization lookup (target + candidate docIds). */
  authorizeProtectedIdentityForSessions?: (input: {
    sessions: readonly IdentitySessionRef[];
    candidateDocIds: readonly string[];
  }) => Promise<ReadonlyMap<string, SessionProtectedIdentityAuthorization> | null>;
  /** Legacy/unit-test single-session doc allowlist lookup (target authorized implicitly when non-null). */
  fetchAuthorizedCloudDocIds?: (session: IdentitySessionRef) => Promise<ReadonlySet<string> | null>;
}

const SHARE_KEY_HASH_CACHE_MAX = 2048;
/** Bounded LRU cache mapping `shareKey` -> rendered `hash` ONLY (never caches large `content`/`prompt` strings). */
const shareKeyHashCache = new Map<string, string | undefined>();

function getCachedShareHash(shareKey: string): { hit: boolean; hash: string | undefined } {
  if (!shareKeyHashCache.has(shareKey)) return { hit: false, hash: undefined };
  const hash = shareKeyHashCache.get(shareKey);
  shareKeyHashCache.delete(shareKey);
  shareKeyHashCache.set(shareKey, hash);
  return { hit: true, hash };
}

function setCachedShareHash(shareKey: string, hash: string | undefined): void {
  if (shareKeyHashCache.has(shareKey)) {
    shareKeyHashCache.delete(shareKey);
  }
  shareKeyHashCache.set(shareKey, hash);
  while (shareKeyHashCache.size > SHARE_KEY_HASH_CACHE_MAX) {
    const oldest = shareKeyHashCache.keys().next().value;
    if (oldest === undefined) break;
    shareKeyHashCache.delete(oldest);
  }
}

export function resetSessionIdentityResolverCacheForTests(): void {
  ensureAclInvalidationSubscription();
  shareKeyHashCache.clear();
  liveProtectedUserIdentityOverlay = null;
  liveProtectedOverlayGeneration = 0;
  globalInvalidationSeq = 0;
  scopedInvalidationSeq = 0;
  lastKnownGlobalServerAclEpoch = 0;
  lastAcceptedPushWatermark = null;
  invalidatedPushWatermark = null;
  scopedInvalidations.length = 0;
}

export function resetLiveOverlayCacheForTests(): void {
  shareKeyHashCache.clear();
}

export function identityResolverCacheStatsForTests(): { size: number; max: number } {
  return { size: shareKeyHashCache.size, max: SHARE_KEY_HASH_CACHE_MAX };
}

async function defaultBoundServerId(): Promise<string | undefined> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    return (await loadCredentials())?.serverId;
  } catch {
    return undefined;
  }
}

export async function defaultActivePairTaskIdForSession(sessionName: string): Promise<string | undefined> {
  try {
    const { getTaskPairStore } = await import('./task-pairs/store.js');
    const { taskPairFocusOf } = await import('./task-pairs/focus.js');
    const { TASK_PAIR_PARTICIPANT_STATUSES } = await import('../../shared/task-pair.js');
    const candidates: string[] = [];
    for (const stored of getTaskPairStore().pairsForSession(sessionName)) {
      const pair = stored.state;
      if (!TASK_PAIR_PARTICIPANT_STATUSES.includes(pair.status)) continue;
      const role = pair.executor === sessionName ? 'executor' : pair.auditor === sessionName ? 'auditor' : undefined;
      if (!role || pair.brain === sessionName) continue;
      candidates.push(pair.taskId);
    }
    if (candidates.length === 0) {
      const { getSession } = await import('../store/session-store.js');
      const session = getSession(sessionName);
      if (session?.pairCreatedMetadata?.pairTaskId) {
        return session.pairCreatedMetadata.pairTaskId;
      }
      return undefined;
    }
    const focus = taskPairFocusOf(sessionName);
    if (focus && candidates.includes(focus)) return focus;
    return candidates[0];
  } catch {
    return undefined;
  }
}

async function resolvePairTaskId(
  session: IdentitySessionRef,
  deps: IdentityResolverDeps,
): Promise<string | undefined> {
  if (session.pairTaskId) return session.pairTaskId;
  if (deps.pairTaskIdForSession) return deps.pairTaskIdForSession(session.name);
  return defaultActivePairTaskIdForSession(session.name);
}

export function profilesForSession<T extends SessionIdentityProfileMeta>(
  profiles: readonly T[],
  session: IdentitySessionRef,
  serverId: string,
  pairTaskId?: string,
): T[] {
  const sessionKey = sessionIdentitySessionKey(serverId, session.name);
  const projectKey = sessionIdentityProjectKey({
    contextNamespace: session.contextNamespace,
    project: session.projectName,
  });
  const effectivePairTaskId = (pairTaskId ?? session.pairTaskId)?.trim();
  return profiles.filter((profile) => (
    (profile.scope === SESSION_IDENTITY_SCOPES.USER && profile.scopeKey === '')
    || (profile.scope === SESSION_IDENTITY_SCOPES.PROJECT && profile.scopeKey === projectKey)
    || (profile.scope === SESSION_IDENTITY_SCOPES.PAIR && Boolean(effectivePairTaskId) && profile.scopeKey === effectivePairTaskId)
    || (profile.scope === SESSION_IDENTITY_SCOPES.SESSION && profile.scopeKey === sessionKey)
  ));
}

interface SessionWithResolvedKeys<T extends IdentitySessionRef> {
  session: T;
  pairTaskId?: string;
}

const MAX_SPLIT_CONSISTENCY_ATTEMPTS = 3;

async function resolveAllSessionKeys<T extends IdentitySessionRef>(
  sessions: readonly T[],
  deps: IdentityResolverDeps,
): Promise<{ serverId: string; entries: SessionWithResolvedKeys<T>[] }> {
  const serverId = (await (deps.boundServerId ?? defaultBoundServerId)()) ?? '';
  const entries: SessionWithResolvedKeys<T>[] = [];
  for (const session of sessions) {
    const pairTaskId = await resolvePairTaskId(session, deps);
    entries.push({ session, pairTaskId });
  }
  return { serverId, entries };
}

function shareKeyForProfiles(applicable: readonly SessionIdentityProfileMeta[], overlayContent = ''): string {
  const ordered = [...applicable].sort((a, b) => (
    (SESSION_IDENTITY_SCOPE_LIST.indexOf(a.scope) - SESSION_IDENTITY_SCOPE_LIST.indexOf(b.scope))
    || (a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0)
  ));
  const baseKey = ordered.map((profile) => `${profile.scope}\0${profile.scopeKey}\0${profile.contentHash}`).join('\n');
  if (!overlayContent) return baseKey;
  return `${baseKey}\n__overlay__\0${identityPromptHash(overlayContent) ?? ''}`;
}

interface VerifiedSessionTargetContext {
  ok: true;
  sessionName: string;
  projectId: string | null;
  projectName: string | null;
  sharedMachineAuthority?: string;
  selector?: AclEpochSelector;
}

async function resolveVerifiedSessionTargetContext(
  session: IdentitySessionRef,
): Promise<VerifiedSessionTargetContext | { ok: false }> {
  const targetName = typeof session.name === 'string' ? session.name.trim() : '';
  if (!targetName) return { ok: false };

  let stored: ReturnType<typeof import('../store/session-store.js').getSession> = undefined;
  let transportRuntime: CanonicalRuntimeAuthorityAdapter | null = session.runtime ?? null;
  try {
    const [{ getSession }, { resolveCanonicalTurnAuthority }] = await Promise.all([
      import('../store/session-store.js'),
      import('./shared-machine-authority-context.js'),
    ]);
    stored = getSession(targetName);
    if (stored?.state === 'stopped' || session.state === 'stopped') {
      return { ok: false };
    }
    const instanceId = session.sessionInstanceId?.trim() || stored?.sessionInstanceId?.trim();
    const runtimeEpoch = session.runtimeEpoch?.trim() || stored?.runtimeEpoch?.trim();
    // Fail closed if runtime instance identity cannot be confirmed.
    if (!instanceId || !runtimeEpoch) {
      return { ok: false };
    }
    if (stored?.sessionInstanceId && stored.sessionInstanceId !== instanceId) {
      return { ok: false };
    }
    if (stored?.runtimeEpoch && stored.runtimeEpoch !== runtimeEpoch) {
      return { ok: false };
    }
    if (session.runtime === undefined) {
      try {
        const { getTransportRuntime } = await import('../agent/session-manager.js');
        transportRuntime = getTransportRuntime(targetName) ?? null;
      } catch {
        transportRuntime = null;
      }
    }
    if (stored?.runtimeType === 'transport' && !transportRuntime) {
      return { ok: false };
    }
    const effectiveState = session.state ?? stored?.state;
    const sma = resolveCanonicalTurnAuthority({
      sessionName: targetName,
      identity: { sessionInstanceId: instanceId, runtimeEpoch },
      sessionRunning: effectiveState === 'running',
      runtime: transportRuntime,
    });
    if (sma.required && !sma.authority) {
      return { ok: false };
    }
    const enterpriseId = typeof session.contextNamespace?.enterpriseId === 'string' && session.contextNamespace.enterpriseId.trim()
      ? session.contextNamespace.enterpriseId.trim()
      : undefined;
    const selector = normalizeSelector({
      ...(sma.actorKind === 'participant' && sma.actorUserId ? { actorUserId: sma.actorUserId } : {}),
      ...(enterpriseId ? { enterpriseId } : {}),
    });
    const projectId = typeof session.contextNamespace?.projectId === 'string' && session.contextNamespace.projectId.trim()
      ? session.contextNamespace.projectId.trim()
      : null;
    const projectName = typeof session.projectName === 'string' && session.projectName.trim()
      ? session.projectName.trim()
      : null;
    return {
      ok: true,
      sessionName: targetName,
      projectId,
      projectName,
      ...(sma.authority ? { sharedMachineAuthority: sma.authority } : {}),
      ...(selector ? { selector } : {}),
    };
  } catch {
    return { ok: false };
  }
}

async function resolveAuthorizedEntriesForSessionsAsync(
  sessions: readonly IdentitySessionRef[],
  deps: Pick<IdentityResolverDeps, 'authorizeProtectedIdentityForSessions' | 'fetchAuthorizedCloudDocIds'> = {},
): Promise<{
  entriesBySession: Map<string, ProtectedCloudDocEntry[]>;
  overlayBySession: Map<string, string>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  const active = getLiveProtectedUserIdentityOverlay();
  const baseSelector = sessions.length === 1 && typeof sessions[0]?.contextNamespace?.enterpriseId === 'string'
    ? normalizeSelector({ enterpriseId: sessions[0].contextNamespace.enterpriseId })
    : undefined;
  if (!active || active.entries.length === 0 || active.candidateDocIds.length === 0) {
    return {
      entriesBySession: new Map(),
      overlayBySession: new Map(),
      snapshot: captureIdentityAuthorizationSnapshot(baseSelector),
    };
  }

  const verifiedBySession = new Map<string, VerifiedSessionTargetContext>();
  const eligibleSessions: Array<{ session: IdentitySessionRef; ctx: VerifiedSessionTargetContext }> = [];
  for (const session of sessions) {
    const ctx = await resolveVerifiedSessionTargetContext(session);
    if (!ctx.ok) continue;
    if (!active.authorizedSessionNames && !active.filter) continue;
    if (active.authorizedSessionNames && !active.authorizedSessionNames.has(ctx.sessionName)) continue;
    if (active.filter && !active.filter(session)) continue;
    if (!isOverlayValidForSelector(active, ctx.selector)) continue;
    verifiedBySession.set(ctx.sessionName, ctx);
    eligibleSessions.push({ session, ctx });
  }

  const singleSelector = eligibleSessions.length === 1
    ? (eligibleSessions[0]!.ctx.selector ?? active.aclSelector ?? baseSelector)
    : active.aclSelector;
  const snapshot = captureIdentityAuthorizationSnapshot(singleSelector);

  const isStillCurrent = (): boolean => (
    isIdentityAuthorizationSnapshotCurrent(snapshot)
    && getLiveProtectedUserIdentityOverlay() === active
  );

  const entriesBySession = new Map<string, ProtectedCloudDocEntry[]>();
  const overlayBySession = new Map<string, string>();
  if (eligibleSessions.length === 0) {
    return { entriesBySession, overlayBySession, snapshot };
  }

  if (deps.authorizeProtectedIdentityForSessions) {
    const batchDecision = await deps.authorizeProtectedIdentityForSessions({
      sessions: eligibleSessions.map((item) => item.session),
      candidateDocIds: active.candidateDocIds,
    }).catch(() => null);
    if (!batchDecision || !isStillCurrent()) {
      return { entriesBySession: new Map(), overlayBySession: new Map(), snapshot: captureIdentityAuthorizationSnapshot(singleSelector) };
    }
    for (const { ctx } of eligibleSessions) {
      const targetAuth = batchDecision.get(ctx.sessionName);
      if (!targetAuth || !targetAuth.authorized || targetAuth.allowedDocIds.size === 0) continue;
      const kept = filterProtectedEntriesByAuthorizedDocs(active.entries, targetAuth.allowedDocIds);
      const rendered = renderProtectedCloudDocEntries(kept);
      if (kept.length > 0 && rendered) {
        entriesBySession.set(ctx.sessionName, kept);
        overlayBySession.set(ctx.sessionName, rendered);
      }
    }
    return { entriesBySession, overlayBySession, snapshot };
  }

  if (deps.fetchAuthorizedCloudDocIds) {
    await Promise.all(eligibleSessions.map(async ({ session, ctx }) => {
      const allowedDocs = await deps.fetchAuthorizedCloudDocIds!(session).catch(() => null);
      if (!allowedDocs || !isStillCurrent()) return;
      const kept = filterProtectedEntriesByAuthorizedDocs(active.entries, allowedDocs);
      const rendered = renderProtectedCloudDocEntries(kept);
      if (kept.length > 0 && rendered) {
        entriesBySession.set(ctx.sessionName, kept);
        overlayBySession.set(ctx.sessionName, rendered);
      }
    }));
    if (!isStillCurrent()) {
      return { entriesBySession: new Map(), overlayBySession: new Map(), snapshot: captureIdentityAuthorizationSnapshot(singleSelector) };
    }
    return { entriesBySession, overlayBySession, snapshot };
  }

  let creds: Awaited<ReturnType<typeof import('./cloud-docs-mcp-deps.js').loadCloudDocsDaemonCredential>>;
  try {
    const { loadCloudDocsDaemonCredential } = await import('./cloud-docs-mcp-deps.js');
    creds = await loadCloudDocsDaemonCredential();
  } catch {
    creds = null;
  }
  if (!creds?.serverUrl || !creds.serverId || !creds.token) {
    return { entriesBySession, overlayBySession, snapshot };
  }

  // Group eligible sessions by operational authority token so every distinct actor gets
  // an isolated batch authorization call and matching sessions coalesce into 1 HTTP call.
  const buckets = new Map<string, Array<{ session: IdentitySessionRef; ctx: VerifiedSessionTargetContext }>>();
  for (const item of eligibleSessions) {
    const authKey = item.ctx.sharedMachineAuthority ?? '';
    let bucket = buckets.get(authKey);
    if (!bucket) {
      bucket = [];
      buckets.set(authKey, bucket);
    }
    bucket.push(item);
  }

  await Promise.all([...buckets.entries()].map(async ([sharedMachineAuthority, bucketItems]) => {
    const bucketSelector = bucketItems.length === 1 ? (bucketItems[0]!.ctx.selector ?? singleSelector) : singleSelector;
    const acl = createSharedMemoryAclSignal(bucketSelector);
    try {
      const { fetchCloudDocIdentityAuthorizations } = await import('./cloud-docs-mcp-client.js');
      const targetsPayload: CloudDocIdentityAuthorizationTarget[] = bucketItems.map(({ ctx }) => ({
        sessionName: ctx.sessionName,
        ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        ...(ctx.projectName ? { projectName: ctx.projectName } : {}),
      }));
      const res = await fetchCloudDocIdentityAuthorizations(
        {
          serverUrl: creds.serverUrl,
          serverId: creds.serverId,
          token: creds.token,
          ...(sharedMachineAuthority ? { sharedMachineAuthority } : {}),
          timeoutMs: 4000,
          signal: acl.signal,
        },
        {
          docIds: active.candidateDocIds,
          targets: targetsPayload,
        },
      );
      if (!res || acl.signal.aborted || !isStillCurrent()) return;
      if (typeof res.aclEpoch === 'number' && res.aclEpoch < active.aclEpoch) return;

      const globalAllowedDocs = new Set(res.allowedDocIds.filter(Boolean));
      const authorizedSet = new Set(res.authorizedSessionNames.filter(Boolean));
      const perTargetMap = new Map((res.targets ?? []).map((t) => [t.sessionName, t]));

      for (const { ctx } of bucketItems) {
        const targetEntry = perTargetMap.get(ctx.sessionName);
        const targetAuthorized = targetEntry ? targetEntry.authorized === true : authorizedSet.has(ctx.sessionName);
        if (!targetAuthorized) continue;
        const allowedForTarget = targetEntry?.allowedDocIds
          ? new Set(targetEntry.allowedDocIds.filter((id) => globalAllowedDocs.has(id)))
          : globalAllowedDocs;
        const kept = filterProtectedEntriesByAuthorizedDocs(active.entries, allowedForTarget);
        const rendered = renderProtectedCloudDocEntries(kept);
        if (kept.length > 0 && rendered) {
          entriesBySession.set(ctx.sessionName, kept);
          overlayBySession.set(ctx.sessionName, rendered);
        }
      }
    } catch {
      // Fail closed on HTTP/transport error -> plain identity only.
    } finally {
      acl.cleanup();
    }
  }));

  if (!isStillCurrent()) {
    return {
      entriesBySession: new Map(),
      overlayBySession: new Map(),
      snapshot: captureIdentityAuthorizationSnapshot(singleSelector),
    };
  }
  return { entriesBySession, overlayBySession, snapshot };
}

/**
 * Filter any caller-supplied prebuilt identity prompt: synchronous callers have no live
 * CloudDoc authorization channel and therefore always strip protected CloudDocs.
 */
export function filterIdentityPromptForSession(
  prompt: string | undefined,
  _session: IdentitySessionRef,
): string | undefined {
  if (!prompt) return undefined;
  const clean = stripProtectedCloudDocsFromUserIdentity(prompt).stripped.trim();
  return clean.length > 0 ? clean : undefined;
}

export async function filterIdentityPromptForSessionWithSnapshotAsync(
  prompt: string | undefined,
  session: IdentitySessionRef,
  deps: Pick<IdentityResolverDeps, 'authorizeProtectedIdentityForSessions' | 'fetchAuthorizedCloudDocIds'> = {},
): Promise<{
  prompt: string | undefined;
  plainPrompt: string | undefined;
  hash: string | undefined;
  plainHash: string | undefined;
  protectedParts: ProtectedCloudDocEntry[];
  snapshot: IdentityAuthorizationSnapshot;
}> {
  if (!prompt) {
    return {
      prompt: undefined,
      plainPrompt: undefined,
      hash: undefined,
      plainHash: undefined,
      protectedParts: [],
      snapshot: captureIdentityAuthorizationSnapshot(),
    };
  }
  const { stripped } = stripProtectedCloudDocsFromUserIdentity(prompt);
  const plainPrompt = stripped.trim().length > 0 ? stripped.trim() : undefined;
  const plainHash = identityPromptHash(plainPrompt);
  const { entriesBySession, overlayBySession, snapshot } = await resolveAuthorizedEntriesForSessionsAsync([session], deps);
  const currentSnapshot = captureIdentityAuthorizationSnapshot(snapshot.selector);
  const authorizedOverlay = overlayBySession.get(session.name.trim()) ?? '';
  const keptEntries = entriesBySession.get(session.name.trim()) ?? [];
  const combined = [plainPrompt ?? '', authorizedOverlay].filter((part) => part.trim().length > 0).join('\n\n').trim();
  const effectivePrompt = combined.length > 0 ? combined : undefined;
  return {
    prompt: effectivePrompt,
    plainPrompt,
    hash: identityPromptHash(effectivePrompt),
    plainHash,
    protectedParts: keptEntries,
    snapshot: currentSnapshot,
  };
}

export async function filterIdentityPromptForSessionAsync(
  prompt: string | undefined,
  session: IdentitySessionRef,
  deps: Pick<IdentityResolverDeps, 'authorizeProtectedIdentityForSessions' | 'fetchAuthorizedCloudDocIds'> = {},
): Promise<string | undefined> {
  return (await filterIdentityPromptForSessionWithSnapshotAsync(prompt, session, deps)).prompt;
}

function sanitizeProfilesAtReadBoundary(profiles: readonly SessionIdentityProfile[]): SessionIdentityProfile[] {
  const cleaned: SessionIdentityProfile[] = [];
  for (const profile of profiles) {
    const stripped = stripProtectedCloudDocsFromUserIdentity(profile.content).stripped;
    if (!stripped) continue;
    cleaned.push(stripped === profile.content ? profile : { ...profile, content: stripped });
  }
  return cleaned;
}

function applyOverlayToProfiles(
  plainProfiles: readonly SessionIdentityProfile[],
  overlayContent: string,
): SessionIdentityProfile[] {
  if (!overlayContent) return [...plainProfiles];
  const existingUser = plainProfiles.find((profile) => profile.scope === SESSION_IDENTITY_SCOPES.USER && profile.scopeKey === '');
  if (existingUser) {
    return plainProfiles.map((profile) => (
      profile === existingUser
        ? { ...profile, content: `${profile.content}\n\n${overlayContent}`.trim() }
        : profile
    ));
  }
  return [
    {
      scope: SESSION_IDENTITY_SCOPES.USER,
      scopeKey: '',
      content: overlayContent,
      contentHash: identityPromptHash(overlayContent) ?? '',
      revision: 1,
      updatedAt: Date.now(),
      source: 'web',
    },
    ...plainProfiles,
  ];
}

function profileMapKey(scope: SessionIdentityProfileMeta['scope'], scopeKey: string): string {
  return `${scope}\0${scopeKey}`;
}

function collectGroupKeys(groups: ReadonlyMap<string, SessionIdentityProfileMeta[]>): SessionIdentityProfileKey[] {
  const neededKeys: SessionIdentityProfileKey[] = [];
  const seenKeyIds = new Set<string>();
  for (const applicable of groups.values()) {
    for (const meta of applicable) {
      const id = profileMapKey(meta.scope, meta.scopeKey);
      if (seenKeyIds.has(id)) continue;
      seenKeyIds.add(id);
      neededKeys.push({ scope: meta.scope, scopeKey: meta.scopeKey });
    }
  }
  return neededKeys;
}

function assembleConsistentGroups(
  groups: ReadonlyMap<string, SessionIdentityProfileMeta[]>,
  fetched: readonly SessionIdentityProfile[],
  groupOverlays?: ReadonlyMap<string, string>,
  cacheAllowed = true,
): { rendered: Map<string, ResolvedIdentity>; plainRendered: Map<string, ResolvedIdentity>; inconsistentShareKeys: Set<string> } {
  const byKey = new Map<string, SessionIdentityProfile>();
  for (const profile of fetched) {
    byKey.set(profileMapKey(profile.scope, profile.scopeKey), profile);
  }
  const rendered = new Map<string, ResolvedIdentity>();
  const plainRendered = new Map<string, ResolvedIdentity>();
  const inconsistentShareKeys = new Set<string>();
  for (const [shareKey, applicable] of groups) {
    const resolvedProfiles: SessionIdentityProfile[] = [];
    let consistent = true;
    for (const meta of applicable) {
      const loaded = byKey.get(profileMapKey(meta.scope, meta.scopeKey));
      if (!loaded || loaded.contentHash !== meta.contentHash) {
        consistent = false;
        break;
      }
      resolvedProfiles.push(loaded);
    }
    if (!consistent) {
      inconsistentShareKeys.add(shareKey);
      continue;
    }
    // Enforce read-boundary stripping across ALL scopes so cached/mocked profiles can never smuggle protected CloudDocs.
    const plainProfiles = sanitizeProfilesAtReadBoundary(resolvedProfiles);
    const plainPrompt = renderSessionIdentityProfiles(plainProfiles);
    const plainResolved: ResolvedIdentity = { prompt: plainPrompt, hash: identityPromptHash(plainPrompt) };
    plainRendered.set(shareKey, plainResolved);

    const overlayContent = groupOverlays?.get(shareKey) ?? '';
    const prompt = overlayContent
      ? renderSessionIdentityProfiles(applyOverlayToProfiles(plainProfiles, overlayContent))
      : plainPrompt;
    const resolved: ResolvedIdentity = { prompt, hash: identityPromptHash(prompt) };
    rendered.set(shareKey, resolved);
    if (cacheAllowed) {
      setCachedShareHash(shareKey, resolved.hash);
    }
  }
  return { rendered, plainRendered, inconsistentShareKeys };
}

function evaluateDriftPlan(
  entries: readonly SessionWithResolvedKeys<IdentityDriftSessionRef>[],
  metadata: readonly SessionIdentityProfileMeta[],
  serverId: string,
  overlayBySession: ReadonlyMap<string, string>,
): {
  candidates: Array<{ session: IdentityDriftSessionRef; shareKey: string }>;
  groupsToLoad: Map<string, SessionIdentityProfileMeta[]>;
  groupOverlays: Map<string, string>;
  emptyDrifted: Array<{ name: string; resolved: ResolvedIdentity; plainResolved: ResolvedIdentity }>;
} {
  const candidates: Array<{ session: IdentityDriftSessionRef; shareKey: string }> = [];
  const groupsToLoad = new Map<string, SessionIdentityProfileMeta[]>();
  const groupOverlays = new Map<string, string>();
  const emptyDrifted: Array<{ name: string; resolved: ResolvedIdentity; plainResolved: ResolvedIdentity }> = [];

  for (const { session, pairTaskId } of entries) {
    const applicable = profilesForSession(metadata, session, serverId, pairTaskId);
    const overlayContent = overlayBySession.get(session.name) ?? '';
    const shareKey = shareKeyForProfiles(applicable, overlayContent);
    const cached = getCachedShareHash(shareKey);
    if (cached.hit && session.appliedIdentityHash === cached.hash) {
      continue;
    }
    if (applicable.length === 0 && !overlayContent) {
      setCachedShareHash(shareKey, undefined);
      if (session.appliedIdentityHash !== undefined) {
        const empty = { prompt: undefined, hash: undefined };
        emptyDrifted.push({ name: session.name, resolved: empty, plainResolved: empty });
      }
      continue;
    }
    candidates.push({ session, shareKey });
    if (!groupsToLoad.has(shareKey)) {
      groupsToLoad.set(shareKey, applicable);
      groupOverlays.set(shareKey, overlayContent);
    }
  }
  return { candidates, groupsToLoad, groupOverlays, emptyDrifted };
}

function finalizeDriftedMap(
  emptyDrifted: ReadonlyArray<{ name: string; resolved: ResolvedIdentity; plainResolved: ResolvedIdentity }>,
  candidates: ReadonlyArray<{ session: IdentityDriftSessionRef; shareKey: string }>,
  rendered: ReadonlyMap<string, ResolvedIdentity>,
  plainRendered: ReadonlyMap<string, ResolvedIdentity>,
  entriesBySession: ReadonlyMap<string, ProtectedCloudDocEntry[]>,
): { drifted: Map<string, ResolvedIdentity>; details: Map<string, ResolvedIdentityDetails> } {
  const drifted = new Map<string, ResolvedIdentity>();
  const details = new Map<string, ResolvedIdentityDetails>();
  for (const { name, resolved, plainResolved } of emptyDrifted) {
    drifted.set(name, resolved);
    details.set(name, {
      ...resolved,
      plainPrompt: plainResolved.prompt,
      plainHash: plainResolved.hash,
      protectedParts: [],
    });
  }
  for (const { session, shareKey } of candidates) {
    const resolved = rendered.get(shareKey);
    const plainResolved = plainRendered.get(shareKey);
    if (resolved && session.appliedIdentityHash !== resolved.hash) {
      drifted.set(session.name, resolved);
      details.set(session.name, {
        ...resolved,
        plainPrompt: plainResolved?.prompt,
        plainHash: plainResolved?.hash,
        protectedParts: entriesBySession.get(session.name) ?? [],
      });
    }
  }
  return { drifted, details };
}

async function resolveOverlaysForEntries(
  entries: readonly SessionWithResolvedKeys<IdentitySessionRef>[],
  deps: IdentityResolverDeps,
  retryOnDrift = true,
): Promise<{
  overlays: Map<string, string>;
  entriesBySession: Map<string, ProtectedCloudDocEntry[]>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  const sessions = entries.map((e) => e.session);
  const { entriesBySession, overlayBySession, snapshot } = await resolveAuthorizedEntriesForSessionsAsync(sessions, deps);
  if (!isIdentityAuthorizationSnapshotCurrent(snapshot)) {
    shareKeyHashCache.clear();
    if (retryOnDrift && getLiveProtectedUserIdentityOverlay()) {
      return resolveOverlaysForEntries(entries, deps, false);
    }
    return {
      overlays: new Map(),
      entriesBySession: new Map(),
      snapshot: captureIdentityAuthorizationSnapshot(snapshot.selector),
    };
  }
  return { overlays: overlayBySession, entriesBySession, snapshot };
}

export async function resolveEffectiveIdentitiesWithSnapshot(
  sessions: readonly IdentitySessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<{
  identities: Map<string, ResolvedIdentity>;
  details: Map<string, ResolvedIdentityDetails>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  if (deps.listProfiles) {
    const [profiles, { serverId, entries }] = await Promise.all([
      deps.listProfiles(),
      resolveAllSessionKeys(sessions, deps),
    ]);
    const { overlays: overlayBySession, entriesBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);
    const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
    const rendered = new Map<string, ResolvedIdentity>();
    const plainRendered = new Map<string, ResolvedIdentity>();
    const out = new Map<string, ResolvedIdentity>();
    const details = new Map<string, ResolvedIdentityDetails>();
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(profiles, session, serverId, pairTaskId);
      const plainProfiles = sanitizeProfilesAtReadBoundary(applicable);
      const baseKey = shareKeyForProfiles(applicable, '');
      let plainResolved = plainRendered.get(baseKey);
      if (!plainResolved) {
        const plainPrompt = renderSessionIdentityProfiles(plainProfiles);
        plainResolved = { prompt: plainPrompt, hash: identityPromptHash(plainPrompt) };
        plainRendered.set(baseKey, plainResolved);
      }

      const overlayContent = stillCurrent ? (overlayBySession.get(session.name) ?? '') : '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent);
      let resolved = rendered.get(shareKey);
      if (!resolved) {
        const prompt = overlayContent
          ? renderSessionIdentityProfiles(applyOverlayToProfiles(plainProfiles, overlayContent))
          : plainResolved.prompt;
        resolved = { prompt, hash: identityPromptHash(prompt) };
        rendered.set(shareKey, resolved);
      }
      out.set(session.name, resolved);
      details.set(session.name, {
        ...resolved,
        plainPrompt: plainResolved.prompt,
        plainHash: plainResolved.hash,
        protectedParts: stillCurrent ? (entriesBySession.get(session.name) ?? []) : [],
      });
    }
    return {
      identities: out,
      details,
      snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
    };
  }

  const { serverId, entries } = await resolveAllSessionKeys(sessions, deps);
  const { overlays: overlayBySession, entriesBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);

  const buildGroups = (metadata: readonly SessionIdentityProfileMeta[], allowOverlays: boolean) => {
    const groups = new Map<string, SessionIdentityProfileMeta[]>();
    const groupOverlays = new Map<string, string>();
    const sessionShareKeys: Array<{ name: string; shareKey: string }> = [];
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(metadata, session, serverId, pairTaskId);
      const overlayContent = allowOverlays ? (overlayBySession.get(session.name) ?? '') : '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent);
      sessionShareKeys.push({ name: session.name, shareKey });
      if (!groups.has(shareKey)) {
        groups.set(shareKey, applicable);
        groupOverlays.set(shareKey, overlayContent);
      }
    }
    return { groups, groupOverlays, sessionShareKeys };
  };

  if (!deps.listMetadata && !deps.getProfilesByKeys) {
    return withLocalSessionIdentityReadSnapshot((reader) => {
      const metadata = reader.listMetadata();
      let useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
      let { groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, useOverlays);
      const keys = collectGroupKeys(groups);
      const fetched = keys.length > 0 ? reader.getProfilesByKeys(keys) : [];
      if (useOverlays && !isIdentityAuthorizationSnapshotCurrent(snapshot)) {
        shareKeyHashCache.clear();
        useOverlays = false;
        ({ groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, false));
      }
      const snapshotStillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
      const { rendered, plainRendered, inconsistentShareKeys } = assembleConsistentGroups(
        groups,
        fetched,
        groupOverlays,
        snapshotStillCurrent,
      );
      if (inconsistentShareKeys.size > 0) {
        throw new Error('identity_store_snapshot_inconsistent');
      }
      const out = new Map<string, ResolvedIdentity>();
      const details = new Map<string, ResolvedIdentityDetails>();
      for (const { name, shareKey } of sessionShareKeys) {
        const resolved = rendered.get(shareKey);
        const plainResolved = plainRendered.get(shareKey);
        if (resolved) {
          out.set(name, resolved);
          details.set(name, {
            ...resolved,
            plainPrompt: plainResolved?.prompt,
            plainHash: plainResolved?.hash,
            protectedParts: snapshotStillCurrent && useOverlays ? (entriesBySession.get(name) ?? []) : [],
          });
        }
      }
      return {
        identities: out,
        details,
        snapshot: snapshotStillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
      };
    });
  }

  const listMetadataFn = deps.listMetadata ?? listLocalSessionIdentityMetadata;
  const getByKeysFn = deps.getProfilesByKeys ?? getLocalSessionIdentityProfilesByKeys;
  for (let attempt = 1; attempt <= MAX_SPLIT_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const metadata = await listMetadataFn();
    let useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
    let { groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, useOverlays);
    const keys = collectGroupKeys(groups);
    const fetched = keys.length > 0 ? await getByKeysFn(keys) : [];
    const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
    if (useOverlays && !stillCurrent) {
      shareKeyHashCache.clear();
      useOverlays = false;
      ({ groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, false));
    }
    const { rendered, plainRendered, inconsistentShareKeys } = assembleConsistentGroups(
      groups,
      fetched,
      groupOverlays,
      stillCurrent,
    );
    if (inconsistentShareKeys.size === 0) {
      const out = new Map<string, ResolvedIdentity>();
      const details = new Map<string, ResolvedIdentityDetails>();
      for (const { name, shareKey } of sessionShareKeys) {
        const resolved = rendered.get(shareKey);
        const plainResolved = plainRendered.get(shareKey);
        if (resolved) {
          out.set(name, resolved);
          details.set(name, {
            ...resolved,
            plainPrompt: plainResolved?.prompt,
            plainHash: plainResolved?.hash,
            protectedParts: stillCurrent && useOverlays ? (entriesBySession.get(name) ?? []) : [],
          });
        }
      }
      return {
        identities: out,
        details,
        snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
      };
    }
  }
  throw new Error('identity_store_snapshot_inconsistent');
}

export async function resolveEffectiveIdentities(
  sessions: readonly IdentitySessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<Map<string, ResolvedIdentity>> {
  return (await resolveEffectiveIdentitiesWithSnapshot(sessions, deps)).identities;
}

export async function resolveDriftedSessionIdentitiesWithSnapshot(
  sessions: readonly IdentityDriftSessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<{
  drifted: Map<string, ResolvedIdentity>;
  details: Map<string, ResolvedIdentityDetails>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  if (deps.listProfiles) {
    const [profiles, { serverId, entries }] = await Promise.all([
      deps.listProfiles(),
      resolveAllSessionKeys(sessions, deps),
    ]);
    const { overlays: overlayBySession, entriesBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);
    const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
    const rendered = new Map<string, ResolvedIdentity>();
    const plainRendered = new Map<string, ResolvedIdentity>();
    const out = new Map<string, ResolvedIdentity>();
    const details = new Map<string, ResolvedIdentityDetails>();
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(profiles, session, serverId, pairTaskId);
      const plainProfiles = sanitizeProfilesAtReadBoundary(applicable);
      const baseKey = shareKeyForProfiles(applicable, '');
      let plainResolved = plainRendered.get(baseKey);
      if (!plainResolved) {
        const plainPrompt = renderSessionIdentityProfiles(plainProfiles);
        plainResolved = { prompt: plainPrompt, hash: identityPromptHash(plainPrompt) };
        plainRendered.set(baseKey, plainResolved);
      }

      const overlayContent = stillCurrent ? (overlayBySession.get(session.name) ?? '') : '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent);
      let resolved = rendered.get(shareKey);
      if (!resolved) {
        const prompt = overlayContent
          ? renderSessionIdentityProfiles(applyOverlayToProfiles(plainProfiles, overlayContent))
          : plainResolved.prompt;
        resolved = { prompt, hash: identityPromptHash(prompt) };
        rendered.set(shareKey, resolved);
      }
      if (session.appliedIdentityHash !== resolved.hash) {
        out.set(session.name, resolved);
        details.set(session.name, {
          ...resolved,
          plainPrompt: plainResolved.prompt,
          plainHash: plainResolved.hash,
          protectedParts: stillCurrent ? (entriesBySession.get(session.name) ?? []) : [],
        });
      }
    }
    return {
      drifted: out,
      details,
      snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
    };
  }

  const { serverId, entries } = await resolveAllSessionKeys(sessions, deps);
  const { overlays: overlayBySession, entriesBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);

  if (!deps.listMetadata && !deps.getProfilesByKeys) {
    return withLocalSessionIdentityReadSnapshot((reader) => {
      const metadata = reader.listMetadata();
      let useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
      let plan = evaluateDriftPlan(
        entries,
        metadata,
        serverId,
        useOverlays ? overlayBySession : new Map<string, string>(),
      );
      if (plan.candidates.length === 0) {
        const finalized = finalizeDriftedMap(plan.emptyDrifted, plan.candidates, new Map(), new Map(), new Map());
        return {
          ...finalized,
          snapshot: useOverlays ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
        };
      }
      const keys = collectGroupKeys(plan.groupsToLoad);
      let fetched = keys.length > 0 ? reader.getProfilesByKeys(keys) : [];
      const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
      if (useOverlays && !stillCurrent) {
        shareKeyHashCache.clear();
        useOverlays = false;
        plan = evaluateDriftPlan(entries, metadata, serverId, new Map<string, string>());
        const fallbackKeys = collectGroupKeys(plan.groupsToLoad);
        fetched = fallbackKeys.length > 0 ? reader.getProfilesByKeys(fallbackKeys) : [];
      }
      const { rendered, plainRendered } = assembleConsistentGroups(
        plan.groupsToLoad,
        fetched,
        plan.groupOverlays,
        stillCurrent,
      );
      const finalized = finalizeDriftedMap(
        plan.emptyDrifted,
        plan.candidates,
        rendered,
        plainRendered,
        stillCurrent && useOverlays ? entriesBySession : new Map(),
      );
      return {
        ...finalized,
        snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
      };
    });
  }

  const listMetadataFn = deps.listMetadata ?? listLocalSessionIdentityMetadata;
  const getByKeysFn = deps.getProfilesByKeys ?? getLocalSessionIdentityProfilesByKeys;
  for (let attempt = 1; attempt <= MAX_SPLIT_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const metadata = await listMetadataFn();
    let useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
    let plan = evaluateDriftPlan(
      entries,
      metadata,
      serverId,
      useOverlays ? overlayBySession : new Map<string, string>(),
    );
    if (plan.candidates.length === 0) {
      const finalized = finalizeDriftedMap(plan.emptyDrifted, plan.candidates, new Map(), new Map(), new Map());
      return {
        ...finalized,
        snapshot: useOverlays ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
      };
    }
    const keys = collectGroupKeys(plan.groupsToLoad);
    let fetched = keys.length > 0 ? await getByKeysFn(keys) : [];
    const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
    if (useOverlays && !stillCurrent) {
      shareKeyHashCache.clear();
      useOverlays = false;
      plan = evaluateDriftPlan(entries, metadata, serverId, new Map<string, string>());
      const fallbackKeys = collectGroupKeys(plan.groupsToLoad);
      fetched = fallbackKeys.length > 0 ? await getByKeysFn(fallbackKeys) : [];
    }
    const { rendered, plainRendered, inconsistentShareKeys } = assembleConsistentGroups(
      plan.groupsToLoad,
      fetched,
      plan.groupOverlays,
      stillCurrent,
    );
    if (inconsistentShareKeys.size === 0 || attempt === MAX_SPLIT_CONSISTENCY_ATTEMPTS) {
      const finalized = finalizeDriftedMap(
        plan.emptyDrifted,
        plan.candidates,
        rendered,
        plainRendered,
        stillCurrent && useOverlays ? entriesBySession : new Map(),
      );
      return {
        ...finalized,
        snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(snapshot.selector),
      };
    }
  }
  return { drifted: new Map(), details: new Map(), snapshot: captureIdentityAuthorizationSnapshot(snapshot.selector) };
}

export async function resolveDriftedSessionIdentities(
  sessions: readonly IdentityDriftSessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<Map<string, ResolvedIdentity>> {
  return (await resolveDriftedSessionIdentitiesWithSnapshot(sessions, deps)).drifted;
}

export async function resolveEffectiveIdentityPromptWithSnapshot(
  session: IdentitySessionRef,
  deps: IdentityResolverDeps = {},
): Promise<{
  prompt: string | undefined;
  plainPrompt: string | undefined;
  hash: string | undefined;
  plainHash: string | undefined;
  protectedParts: ReadonlyArray<ProtectedCloudDocEntry>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  try {
    const { details, snapshot } = await resolveEffectiveIdentitiesWithSnapshot([session], deps);
    const entry = details.get(session.name);
    return {
      prompt: entry?.prompt,
      plainPrompt: entry?.plainPrompt,
      hash: entry?.hash,
      plainHash: entry?.plainHash,
      protectedParts: entry?.protectedParts ?? [],
      snapshot,
    };
  } catch (error) {
    incrementCounter('identity.resolve_failed');
    logger.warn(
      { session: session.name, reason: error instanceof Error ? error.name : 'unknown' },
      'Session identity could not be resolved; the session proceeds without an identity until the next identity sync',
    );
    return {
      prompt: undefined,
      plainPrompt: undefined,
      hash: undefined,
      plainHash: undefined,
      protectedParts: [],
      snapshot: captureIdentityAuthorizationSnapshot(),
    };
  }
}

export async function resolveEffectiveIdentityPrompt(
  session: IdentitySessionRef,
  deps: IdentityResolverDeps = {},
): Promise<string | undefined> {
  return (await resolveEffectiveIdentityPromptWithSnapshot(session, deps)).prompt;
}

/**
 * Persist explicit SESSION identity created at session start, stripping all protected CloudDocs
 * fragments at the persistence boundary so offline restarts/sync never treat them as plain rules.
 */
export async function persistExplicitSessionIdentity(
  sessionName: string,
  content: string,
  deps: IdentityPersistDeps = {},
): Promise<boolean> {
  try {
    const serverId = (await (deps.boundServerId ?? defaultBoundServerId)()) ?? '';
    const scopeKey = sessionIdentitySessionKey(serverId, sessionName);
    const plainContent = stripProtectedCloudDocsFromUserIdentity(content).stripped;
    if (!plainContent) {
      await (deps.removeProfile ?? removeLocalSessionIdentityProfileQuiet)(
        SESSION_IDENTITY_SCOPES.SESSION,
        scopeKey,
      );
      return true;
    }
    await (deps.putProfile ?? putLocalSessionIdentityProfile)({
      scope: SESSION_IDENTITY_SCOPES.SESSION,
      scopeKey,
      content: plainContent,
      source: 'web',
    });
    return true;
  } catch (error) {
    incrementCounter('identity.persist_failed');
    logger.warn(
      { session: sessionName, reason: error instanceof Error ? error.name : 'unknown' },
      'The identity chosen at session start could not be saved to the identity store; it applies to this run only',
    );
    return false;
  }
}
