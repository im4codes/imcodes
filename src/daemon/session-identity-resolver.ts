import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SCOPE_LIST,
  renderSessionIdentityProfiles,
  sessionIdentityCanonicalProjectKey,
  sessionIdentityLocalProjectOverrideKey,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  type SessionIdentityProfile,
} from '../../shared/session-identity.js';
import {
  buildOrgUnitIdentitySections,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
  type OrgUnitIdentitySection,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import {
  getLocalOrgUnitsSnapshot,
  localOrgUnitsDbPath,
} from './org-units-local-store.js';
import {
  buildOrgSubordinatesSection,
  type OrgSubordinatesPromptSection,
} from './org-subordinates-prompt.js';
import {
  getAdvisoryCouncilConfigFromSession,
  type AdvisoryCouncilConfig,
} from '../../shared/advisory-council.js';
import {
  buildAdvisoryCouncilSection,
  type AdvisoryCouncilPromptSection,
} from './advisory-council-prompt.js';
import type { CloudDocIdentityAuthorizationTarget } from '../../shared/cloud-docs.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import { incrementCounter } from '../util/metrics.js';
import logger from '../util/logger.js';
import { getSession } from '../store/session-store.js';
import {
  resolveCanonicalTurnAuthority,
  type CanonicalRuntimeAuthorityAdapter,
} from './shared-machine-authority-context.js';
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
  getKnownServerAclEpochWatermark,
  getSharedMemoryAclEpoch,
  onSharedMemoryAclInvalidated,
  type AclEpochSelector,
  type AclInvalidationMeta,
} from './shared-context-acl-state.js';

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

export interface SessionTargetAuthorityBinding {
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  actorKind: 'owner' | 'participant';
  actorUserId: string | null;
  authorityDigest: string | null;
}

export interface ConfirmedTargetAuthorizationResult {
  serverId: string;
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  actorKind: 'owner' | 'participant';
  actorUserId: string;
  aclEpoch: number;
  allowedDocIds: string[];
}

export interface IdentityAuthorizationSnapshot {
  aclEpoch: number;
  scopedAclEpoch: number;
  selector?: AclEpochSelector;
  globalInvalidationSeq: number;
  scopedInvalidationSeq: number;
  overlayGeneration: number;
  crossProcessToken: string;
  /** Exact session/instance/epoch/actor binding when confirmed for a specific target. */
  targetBinding?: SessionTargetAuthorityBinding;
  /** Server-confirmed per-target authorization proof & allowed document IDs carried to final materialization. */
  confirmedTargetAuthorization?: ConfirmedTargetAuthorizationResult;
  /** Unique per-target grant identifier so same-text re-authorization still re-applies cleanly. */
  proofId?: string;
}

interface ActiveIdentityLaunchBinding {
  launchToken: string;
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  priorRuntimeEpoch?: string;
  runtimeType: 'process' | 'transport';
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}

const activeLaunchBindings = new Map<string, ActiveIdentityLaunchBinding>();
const appliedTargetProofs = new Map<string, IdentityAuthorizationSnapshot>();
let nextTargetProofSeq = 0;
let liveTransportRuntimeLookup: ((sessionName: string) => CanonicalRuntimeAuthorityAdapter | null | undefined) | null = null;
let liveTransportIdentityStateLookup: ((sessionName: string) => { effectiveHash?: string; authorized?: boolean } | undefined) | null = null;

export function registerLiveTransportRuntimeLookup(
  lookup: (sessionName: string) => CanonicalRuntimeAuthorityAdapter | null | undefined,
  identityStateLookup?: (sessionName: string) => { effectiveHash?: string; authorized?: boolean } | undefined,
): void {
  liveTransportRuntimeLookup = lookup;
  if (identityStateLookup) {
    liveTransportIdentityStateLookup = identityStateLookup;
  }
}

/**
 * Registers an in-flight launch or restart transition so identity resolution during
 * launch/relaunch can authorize a brand-new `runtimeEpoch` before `upsertSession` persists it.
 */
export function registerIdentityLaunchBinding(input: {
  sessionName: string;
  sessionInstanceId: string;
  runtimeEpoch: string;
  priorRuntimeEpoch?: string;
  runtimeType: 'process' | 'transport';
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
}): string {
  const launchToken = randomUUID();
  activeLaunchBindings.set(input.sessionName, {
    launchToken,
    sessionName: input.sessionName,
    sessionInstanceId: input.sessionInstanceId,
    runtimeEpoch: input.runtimeEpoch,
    ...(input.priorRuntimeEpoch ? { priorRuntimeEpoch: input.priorRuntimeEpoch } : {}),
    runtimeType: input.runtimeType,
    ...(input.runtime !== undefined ? { runtime: input.runtime } : {}),
  });
  return launchToken;
}

export function clearIdentityLaunchBinding(sessionName: string, launchToken: string): void {
  const cur = activeLaunchBindings.get(sessionName);
  if (cur && cur.launchToken === launchToken) {
    activeLaunchBindings.delete(sessionName);
  }
}

export function recordAppliedSessionIdentityProof(
  sessionName: string,
  proof: IdentityAuthorizationSnapshot | null | undefined,
): void {
  const clean = sessionName.trim();
  if (!clean) return;
  if (!proof || !proof.targetBinding || !proof.proofId) {
    appliedTargetProofs.delete(clean);
    return;
  }
  appliedTargetProofs.set(clean, proof);
}

export function getAppliedSessionIdentityProof(sessionName: string): IdentityAuthorizationSnapshot | undefined {
  return appliedTargetProofs.get(sessionName.trim());
}

export function clearAppliedSessionIdentityProof(sessionName: string): void {
  appliedTargetProofs.delete(sessionName.trim());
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
const confirmedTargetServerAclWatermarks = new Map<string, number>();

function buildTargetServerWatermarkKey(
  serverId: string,
  binding: Pick<SessionTargetAuthorityBinding, 'sessionName' | 'sessionInstanceId' | 'actorKind' | 'actorUserId'>,
  selector?: AclEpochSelector,
): string {
  const ent = selector?.enterpriseId?.trim() || '*';
  const actor = binding.actorUserId?.trim() || '*';
  return `${serverId}|${binding.sessionName}|${binding.sessionInstanceId}|${binding.actorKind}|${actor}|${ent}`;
}

function recordConfirmedTargetServerAclWatermark(
  serverId: string,
  binding: Pick<SessionTargetAuthorityBinding, 'sessionName' | 'sessionInstanceId' | 'actorKind' | 'actorUserId'>,
  epoch: number,
  selector?: AclEpochSelector,
): void {
  if (!Number.isFinite(epoch)) return;
  const normalized = Math.trunc(epoch);
  const key = buildTargetServerWatermarkKey(serverId, binding, selector);
  const prev = confirmedTargetServerAclWatermarks.get(key) ?? 0;
  if (normalized > prev) {
    confirmedTargetServerAclWatermarks.set(key, normalized);
  }
}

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

export function getLastAcceptedPushWatermark(): { revision: number; updatedAt: number; globalEpoch: number } | null {
  return lastAcceptedPushWatermark ? { ...lastAcceptedPushWatermark } : null;
}

export function getInvalidatedPushWatermark(): { revision: number; updatedAt: number; globalEpoch: number } | null {
  return invalidatedPushWatermark ? { ...invalidatedPushWatermark } : null;
}

const handleAclInvalidated = (_epoch: number, selector?: AclEpochSelector, meta?: AclInvalidationMeta) => {
  const normSelector = normalizeSelector(selector);
  shareKeyHashCache.clear();
  if (meta?.reconnectOnly) {
    // Reconnect clears local snapshots and overlays immediately, WITHOUT advancing server ACL epoch watermarks.
    globalInvalidationSeq += 1;
    setLiveProtectedUserIdentityOverlay(null);
    return;
  }
  if (!normSelector) {
    // Global invalidation: clears whole overlay; server watermark advances ONLY from explicit server epoch evidence.
    globalInvalidationSeq += 1;
    if (typeof meta?.serverAclEpoch === 'number' && Number.isFinite(meta.serverAclEpoch)) {
      const numericEpoch = Math.trunc(meta.serverAclEpoch);
      if (numericEpoch > lastKnownGlobalServerAclEpoch) {
        lastKnownGlobalServerAclEpoch = numericEpoch;
      }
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
  const knownServerFloor = Math.max(
    lastKnownGlobalServerAclEpoch,
    getKnownServerAclEpochWatermark(liveProtectedUserIdentityOverlay.aclSelector),
  );
  if (
    liveProtectedUserIdentityOverlay.aclEpoch < knownServerFloor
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

export interface LiveSessionBindingTarget {
  sessionName?: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  state?: string;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
  launchToken?: string;
}

export function captureIdentityAuthorizationSnapshot(
  selector?: AclEpochSelector,
  targetBinding?: SessionTargetAuthorityBinding,
): IdentityAuthorizationSnapshot {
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
    ...(targetBinding ? { targetBinding, proofId: `proof_${++nextTargetProofSeq}_${liveProtectedOverlayGeneration}_${getSharedMemoryAclEpoch()}` } : {}),
  };
}

function getKnownTargetServerAclEpochWatermark(
  selector?: AclEpochSelector,
  overlay?: ActiveProtectedOverlay | null,
  targetIdentity?: {
    serverId: string;
    binding: Pick<SessionTargetAuthorityBinding, 'sessionName' | 'sessionInstanceId' | 'actorKind' | 'actorUserId'>;
  },
): number {
  let maxEpoch = Math.max(
    lastKnownGlobalServerAclEpoch,
    getKnownServerAclEpochWatermark(selector),
  );
  if (
    overlay
    && (!selector || !overlay.aclSelector || selectorsOverlap(selector, overlay.aclSelector))
    && overlay.aclEpoch > maxEpoch
  ) {
    maxEpoch = overlay.aclEpoch;
  }
  if (targetIdentity) {
    const targetEpoch = confirmedTargetServerAclWatermarks.get(
      buildTargetServerWatermarkKey(targetIdentity.serverId, targetIdentity.binding, selector),
    ) ?? 0;
    if (targetEpoch > maxEpoch) {
      maxEpoch = targetEpoch;
    }
  }
  return maxEpoch;
}

function targetBindingsMatch(a: SessionTargetAuthorityBinding, b: SessionTargetAuthorityBinding): boolean {
  return (
    a.sessionName === b.sessionName
    && a.sessionInstanceId === b.sessionInstanceId
    && a.runtimeEpoch === b.runtimeEpoch
    && a.actorKind === b.actorKind
    && a.actorUserId === b.actorUserId
    && a.authorityDigest === b.authorityDigest
  );
}

export function isIdentityAuthorizationSnapshotCurrent(
  snapshot: IdentityAuthorizationSnapshot,
  liveTarget?: LiveSessionBindingTarget,
  options?: { requireConfirmedAuthorization?: boolean },
): boolean {
  const globalEpochNow = getSharedMemoryAclEpoch();
  if (
    globalEpochNow !== snapshot.aclEpoch
    || globalInvalidationSeq !== snapshot.globalInvalidationSeq
    || liveProtectedOverlayGeneration !== snapshot.overlayGeneration
    || getCrossProcessAclEpochToken(snapshot.selector) !== snapshot.crossProcessToken
  ) {
    return false;
  }
  let epochCurrent = false;
  if (snapshot.selector) {
    if (getSharedMemoryAclEpoch(snapshot.selector) !== snapshot.scopedAclEpoch) {
      return false;
    }
    epochCurrent = true;
    for (let i = scopedInvalidations.length - 1; i >= 0; i -= 1) {
      const rec = scopedInvalidations[i]!;
      if (rec.seq <= snapshot.scopedInvalidationSeq) break;
      if (selectorsOverlap(snapshot.selector, rec.selector)) {
        epochCurrent = false;
        break;
      }
    }
  } else {
    epochCurrent = scopedInvalidationSeq === snapshot.scopedInvalidationSeq;
  }
  if (!epochCurrent) return false;

  if (snapshot.targetBinding) {
    const live = readVerifiedTargetBindingSync({
      name: liveTarget?.sessionName ?? snapshot.targetBinding.sessionName,
      sessionInstanceId: liveTarget?.sessionInstanceId,
      runtimeEpoch: liveTarget?.runtimeEpoch,
      state: liveTarget?.state,
      runtime: liveTarget?.runtime,
      launchToken: liveTarget?.launchToken,
    });
    if (!live.ok || !targetBindingsMatch(snapshot.targetBinding, live.binding)) {
      return false;
    }
    if (options?.requireConfirmedAuthorization !== false) {
      const confirmed = snapshot.confirmedTargetAuthorization;
      const minConfirmedAclEpoch = confirmed
        ? getKnownTargetServerAclEpochWatermark(snapshot.selector, liveProtectedUserIdentityOverlay, {
            serverId: confirmed.serverId,
            binding: live.binding,
          })
        : 0;
      if (
        !confirmed
        || !confirmed.serverId
        || confirmed.sessionName !== live.binding.sessionName
        || confirmed.sessionInstanceId !== live.binding.sessionInstanceId
        || confirmed.runtimeEpoch !== live.binding.runtimeEpoch
        || confirmed.actorKind !== live.binding.actorKind
        || !confirmed.actorUserId
        || (live.binding.actorUserId !== null && confirmed.actorUserId !== live.binding.actorUserId)
        || typeof confirmed.aclEpoch !== 'number'
        || !Number.isFinite(confirmed.aclEpoch)
        || confirmed.aclEpoch < minConfirmedAclEpoch
        || !Array.isArray(confirmed.allowedDocIds)
        || confirmed.allowedDocIds.length === 0
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Single unified materialization gate used before sync apply, process private write,
 * transport initialize, turn assembly, and outbound RPC prompt submission.
 * Falls back directly to `plainPrompt` without string heuristics whenever the proof or
 * live session/instance/epoch/actor binding is absent or no longer current.
 */
export function materializeSessionIdentityPrompt(
  promptOrResolved: string | { prompt?: string; plainPrompt?: string; proof?: IdentityAuthorizationSnapshot | null } | undefined,
  snapshotOrLiveTarget?: IdentityAuthorizationSnapshot | null | LiveSessionBindingTarget,
  plainFallbackOrLiveTarget?: string | LiveSessionBindingTarget,
): string | undefined {
  if (!promptOrResolved) return undefined;
  const prompt = typeof promptOrResolved === 'string' ? promptOrResolved : promptOrResolved.prompt;
  if (!prompt) return undefined;

  const isSnapshotObj = (val: unknown): val is IdentityAuthorizationSnapshot => (
    Boolean(val && typeof val === 'object' && 'aclEpoch' in (val as Record<string, unknown>) && 'globalInvalidationSeq' in (val as Record<string, unknown>))
  );
  const explicitSnapshot = isSnapshotObj(snapshotOrLiveTarget)
    ? snapshotOrLiveTarget
    : (typeof promptOrResolved !== 'string' ? (promptOrResolved.proof ?? null) : null);
  const liveTarget: LiveSessionBindingTarget | undefined = (
    plainFallbackOrLiveTarget && typeof plainFallbackOrLiveTarget === 'object'
      ? plainFallbackOrLiveTarget
      : (!isSnapshotObj(snapshotOrLiveTarget) && snapshotOrLiveTarget && typeof snapshotOrLiveTarget === 'object'
          ? snapshotOrLiveTarget
          : undefined)
  );
  const plainFallback = typeof plainFallbackOrLiveTarget === 'string' ? plainFallbackOrLiveTarget : undefined;

  if (explicitSnapshot && isIdentityAuthorizationSnapshotCurrent(explicitSnapshot, liveTarget)) {
    return prompt;
  }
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
 * Final-boundary enforcement helper: delegates to `materializeSessionIdentityPrompt`.
 */
export function enforceCurrentAuthorizationOnPrompt(
  promptOrResolved: string | { prompt?: string; plainPrompt?: string; proof?: IdentityAuthorizationSnapshot | null } | undefined,
  snapshot: IdentityAuthorizationSnapshot | null | undefined,
  plainFallbackOrLiveTarget?: string | LiveSessionBindingTarget,
): string | undefined {
  if (!snapshot) {
    return materializeSessionIdentityPrompt(promptOrResolved, null, plainFallbackOrLiveTarget);
  }
  return materializeSessionIdentityPrompt(promptOrResolved, snapshot, plainFallbackOrLiveTarget);
}

/**
 * Checks whether a session's applied authorization proof differs from the target's
 * current proof, distinguishing proof transitions from identical rendered text.
 */
export function hasSessionIdentityProofChanged(
  sessionName: string,
  nextProof: IdentityAuthorizationSnapshot | undefined,
  hasProtectedParts: boolean,
  expectedHash?: string | null,
): boolean {
  const cleanName = sessionName.trim();
  const prev = appliedTargetProofs.get(cleanName);
  const liveRuntimeState = liveTransportIdentityStateLookup?.(cleanName);
  if (expectedHash !== null && liveRuntimeState && liveRuntimeState.effectiveHash !== expectedHash) {
    return true;
  }
  if (!hasProtectedParts) {
    return Boolean(prev);
  }
  if (!nextProof || !nextProof.proofId || !nextProof.targetBinding) {
    return Boolean(prev);
  }
  if (!prev || !prev.proofId || prev.proofId !== nextProof.proofId) {
    return true;
  }
  if (!isIdentityAuthorizationSnapshotCurrent(prev)) {
    return true;
  }
  if (!prev.targetBinding || !targetBindingsMatch(prev.targetBinding, nextProof.targetBinding)) {
    return true;
  }
  if (liveRuntimeState && liveRuntimeState.authorized === false) {
    return true;
  }
  return false;
}

/**
 * The ONE place a session's effective identity prompt is derived.
 */
export interface IdentitySessionRef {
  name: string;
  projectName?: string;
  parentSession?: string | null;
  contextNamespace?: { projectId?: unknown; enterpriseId?: unknown } | null;
  pairTaskId?: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  state?: string;
  runtime?: CanonicalRuntimeAuthorityAdapter | null;
  launchToken?: string;
  transportConfig?: unknown;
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
  proof?: IdentityAuthorizationSnapshot;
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
  /** Optional org-unit tree snapshot seam for unit-identity inheritance tests. */
  getOrgUnitsSnapshot?: () => OrgUnitTreeSnapshot | null;
  /** Optional session lookup seam for resolving advisory council seats deterministically. */
  getSession?: (sessionName: string) => { state?: string | null; transportConfig?: unknown } | null | undefined;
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
  activeLaunchBindings.clear();
  appliedTargetProofs.clear();
  nextTargetProofSeq = 0;
  liveProtectedUserIdentityOverlay = null;
  liveProtectedOverlayGeneration = 0;
  globalInvalidationSeq = 0;
  scopedInvalidationSeq = 0;
  lastKnownGlobalServerAclEpoch = 0;
  lastAcceptedPushWatermark = null;
  invalidatedPushWatermark = null;
  scopedInvalidations.length = 0;
  confirmedTargetServerAclWatermarks.clear();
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
  const localOverrideKey = serverId && projectKey
    ? sessionIdentityLocalProjectOverrideKey(serverId, projectKey)
    : '';
  const hasLocalOverride = Boolean(
    localOverrideKey
    && profiles.some((profile) => profile.scope === SESSION_IDENTITY_SCOPES.PROJECT && profile.scopeKey === localOverrideKey),
  );
  const effectiveProjectKey = hasLocalOverride ? localOverrideKey : projectKey;
  const effectivePairTaskId = (pairTaskId ?? session.pairTaskId)?.trim();
  return profiles.filter((profile) => (
    (profile.scope === SESSION_IDENTITY_SCOPES.USER && profile.scopeKey === '')
    || (profile.scope === SESSION_IDENTITY_SCOPES.PROJECT && Boolean(effectiveProjectKey) && profile.scopeKey === effectiveProjectKey)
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

function loadOrgUnitsSnapshotForResolver(
  deps: Pick<IdentityResolverDeps, 'getOrgUnitsSnapshot'>,
  serverId?: string,
): OrgUnitTreeSnapshot | null {
  let snapshot: OrgUnitTreeSnapshot | null;
  if (deps.getOrgUnitsSnapshot) {
    snapshot = deps.getOrgUnitsSnapshot();
  } else {
    try {
      if (!existsSync(localOrgUnitsDbPath())) return null;
      snapshot = getLocalOrgUnitsSnapshot();
    } catch {
      return null;
    }
  }
  if (!snapshot) return null;
  // Require verified owner serverId & userId for production cache reads; never leak unbound or ownerless rows.
  if (!deps.getOrgUnitsSnapshot && (!snapshot.serverId?.trim() || !snapshot.userId?.trim())) {
    return null;
  }
  if (serverId !== undefined) {
    const cleanServerId = serverId.trim();
    if (!cleanServerId) return null;
    if (snapshot.serverId?.trim() && snapshot.serverId.trim() !== cleanServerId) {
      return null;
    }
  }
  if (snapshot.userId) {
    const owner = snapshot.userId;
    return {
      ...snapshot,
      units: snapshot.units.filter((u) => !u.userId || u.userId === owner),
      bindings: snapshot.bindings.filter((b) => !b.userId || b.userId === owner),
    };
  }
  return snapshot;
}

function resolveOrgUnitSectionsForSession(
  snapshot: OrgUnitTreeSnapshot | null,
  session: IdentitySessionRef,
  serverId: string,
): OrgUnitIdentitySection[] {
  const cleanServerId = serverId.trim();
  if (!cleanServerId) return [];
  if (!snapshot || snapshot.units.length === 0 || snapshot.bindings.length === 0) return [];
  if (!snapshot.serverId?.trim() || snapshot.serverId.trim() !== cleanServerId) return [];
  if (snapshot.userId !== undefined && !snapshot.userId.trim()) return [];
  let parentSession: string | null = null;
  if (session.parentSession !== undefined) {
    parentSession = typeof session.parentSession === 'string' && session.parentSession.trim()
      ? session.parentSession.trim()
      : null;
  } else {
    try {
      const storedParent = getSession(session.name)?.parentSession;
      parentSession = typeof storedParent === 'string' && storedParent.trim() ? storedParent.trim() : null;
    } catch {
      parentSession = null;
    }
  }
  const canonicalProjectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: session.contextNamespace });
  // Keep canonicalProjectKey and fallback projectName distinct so a project-name
  // binding still applies when contextNamespace.projectId is a canonical repo key.
  const explicitProjectName = typeof session.projectName === 'string' && session.projectName.trim()
    ? session.projectName.trim()
    : '';
  const projectKey = explicitProjectName
    || (!canonicalProjectKey
      ? sessionIdentityProjectKey({ contextNamespace: session.contextNamespace, project: session.projectName })
      : '');
  const leafUnitId = resolveSessionOrgUnitId(snapshot.bindings, {
    serverId: cleanServerId,
    sessionName: session.name,
    parentSession,
    canonicalProjectKey,
    projectKey,
  });
  if (!leafUnitId) return [];
  const chain = resolveOrgUnitAncestorChain(snapshot.units, leafUnitId);
  const sanitized = chain.map((unit) => {
    const { stripped, protectedOverlay } = stripProtectedCloudDocsFromUserIdentity(unit.identityContent);
    return protectedOverlay === null ? unit : { ...unit, identityContent: stripped };
  });
  return buildOrgUnitIdentitySections(sanitized);
}

/**
 * Determine whether a session currently belongs to an org unit in the local
 * org-units snapshot (via unit head assignment or explicit session/project binding).
 */
export function isSessionBoundToLocalOrgUnit(
  sessionName: string,
  session?: Pick<IdentitySessionRef, 'parentSession' | 'projectName' | 'contextNamespace'> | null,
  serverId?: string,
): boolean {
  const cleanServerId = typeof serverId === 'string' ? serverId.trim() : '';
  if (!cleanServerId) return false;
  const cleanSession = sessionName.trim();
  if (!cleanSession) return false;
  const snapshot = loadOrgUnitsSnapshotForResolver({}, cleanServerId);
  if (!snapshot || snapshot.units.length === 0) return false;
  if (snapshot.units.some((u) => u.headServerId === cleanServerId && u.headSessionKey === cleanSession)) {
    return true;
  }
  if (snapshot.bindings.length === 0) return false;
  let stored = session;
  if (!stored) {
    try {
      stored = getSession(cleanSession);
    } catch {
      stored = null;
    }
  }
  const parentSession = typeof stored?.parentSession === 'string' && stored.parentSession.trim()
    ? stored.parentSession.trim()
    : null;
  const canonicalProjectKey = sessionIdentityCanonicalProjectKey({ contextNamespace: stored?.contextNamespace });
  const explicitProjectName = typeof stored?.projectName === 'string' && stored.projectName.trim()
    ? stored.projectName.trim()
    : '';
  const projectKey = explicitProjectName
    || (!canonicalProjectKey
      ? sessionIdentityProjectKey({ contextNamespace: stored?.contextNamespace, project: stored?.projectName })
      : '');
  const leafUnitId = resolveSessionOrgUnitId(snapshot.bindings, {
    serverId: cleanServerId,
    sessionName: cleanSession,
    parentSession,
    canonicalProjectKey,
    projectKey,
  });
  return leafUnitId !== null && snapshot.units.some((u) => u.id === leafUnitId);
}

function resolveOrgSubordinatesForSession(
  snapshot: OrgUnitTreeSnapshot | null,
  session: IdentitySessionRef,
  serverId: string,
): OrgSubordinatesPromptSection | null {
  const cleanServerId = serverId.trim();
  if (!cleanServerId || !snapshot || snapshot.units.length === 0) return null;
  if (!snapshot.serverId?.trim() || snapshot.serverId.trim() !== cleanServerId) return null;
  if (snapshot.userId !== undefined && !snapshot.userId.trim()) return null;
  return buildOrgSubordinatesSection(snapshot, { serverId: cleanServerId, sessionName: session.name });
}

function resolveAdvisoryCouncilForSession(
  session: IdentitySessionRef,
  deps: Pick<IdentityResolverDeps, 'getSession'>,
): AdvisoryCouncilPromptSection | null {
  const lookup = deps.getSession ?? ((name: string) => {
    try {
      return getSession(name);
    } catch {
      return undefined;
    }
  });
  let councilConfig: AdvisoryCouncilConfig | null = null;
  if (session.transportConfig !== undefined) {
    councilConfig = getAdvisoryCouncilConfigFromSession({
      transportConfig: session.transportConfig as Record<string, unknown> | undefined,
    });
  } else {
    try {
      const stored = lookup(session.name);
      if (stored && stored.transportConfig !== undefined) {
        councilConfig = getAdvisoryCouncilConfigFromSession({
          transportConfig: stored.transportConfig as Record<string, unknown> | undefined,
        });
      }
    } catch {
      councilConfig = null;
    }
  }
  if (!councilConfig) return null;
  return buildAdvisoryCouncilSection(councilConfig, {
    getSession: lookup,
    treatMissingAsRemoved: true,
  });
}

function buildExtraOrgBlocks(
  orgSubordinates: OrgSubordinatesPromptSection | null | undefined,
  advisoryCouncil: AdvisoryCouncilPromptSection | null | undefined,
): string[] | undefined {
  const blocks: string[] = [];
  if (orgSubordinates) blocks.push(orgSubordinates.content);
  if (advisoryCouncil) blocks.push(advisoryCouncil.content);
  return blocks.length > 0 ? blocks : undefined;
}

/**
 * True when `fromSessionName` is the exact head session of an org unit on this daemon
 * and `toSessionName` is the exact head session of one of its direct subordinate units.
 */
export function isLocalOrgHeadToSubordinateHead(
  fromSessionName: string,
  toSessionName: string,
  snapshotOverride?: OrgUnitTreeSnapshot | null,
  expectedServerId?: string | null,
): boolean {
  const cleanFrom = fromSessionName.trim();
  const cleanTo = toSessionName.trim();
  if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return false;
  if (expectedServerId !== undefined) {
    const cleanExpected = typeof expectedServerId === 'string' ? expectedServerId.trim() : '';
    if (!cleanExpected) return false;
  }
  const snapshot = snapshotOverride !== undefined
    ? snapshotOverride
    : loadOrgUnitsSnapshotForResolver({}, expectedServerId ?? undefined);
  const cleanServerId = snapshot?.serverId?.trim();
  if (!snapshot || !cleanServerId || snapshot.units.length === 0) return false;
  if (expectedServerId !== undefined && cleanServerId !== (expectedServerId ?? '').trim()) return false;
  const headUnitIds = new Set<string>();
  for (const unit of snapshot.units) {
    if (unit.headServerId?.trim() === cleanServerId && unit.headSessionKey?.trim() === cleanFrom) {
      headUnitIds.add(unit.id);
    }
  }
  if (headUnitIds.size === 0) return false;
  return snapshot.units.some((unit) => (
    unit.parentId !== null
    && headUnitIds.has(unit.parentId)
    && unit.headServerId?.trim() === cleanServerId
    && unit.headSessionKey?.trim() === cleanTo
  ));
}

/**
 * True when `fromSessionName` is the exact head session of an org unit on this daemon
 * and `toSessionName` is the exact head session of its direct parent or any ancestor
 * unit in the same org tree (cycle-safe, same server).
 */
export function isLocalOrgSubordinateToAncestorHead(
  fromSessionName: string,
  toSessionName: string,
  snapshotOverride?: OrgUnitTreeSnapshot | null,
  expectedServerId?: string | null,
): boolean {
  const cleanFrom = fromSessionName.trim();
  const cleanTo = toSessionName.trim();
  if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return false;
  if (expectedServerId !== undefined) {
    const cleanExpected = typeof expectedServerId === 'string' ? expectedServerId.trim() : '';
    if (!cleanExpected) return false;
  }
  const snapshot = snapshotOverride !== undefined
    ? snapshotOverride
    : loadOrgUnitsSnapshotForResolver({}, expectedServerId ?? undefined);
  const cleanServerId = snapshot?.serverId?.trim();
  if (!snapshot || !cleanServerId || snapshot.units.length === 0) return false;
  if (expectedServerId !== undefined && cleanServerId !== (expectedServerId ?? '').trim()) return false;
  const byId = new Map(snapshot.units.map((unit) => [unit.id, unit] as const));
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const unit of snapshot.units) {
    if (unit.headServerId?.trim() === cleanServerId && unit.headSessionKey?.trim() === cleanFrom) {
      if (unit.parentId && !visited.has(unit.parentId)) {
        visited.add(unit.parentId);
        queue.push(unit.parentId);
      }
    }
  }
  while (queue.length > 0) {
    const ancestorId = queue.shift()!;
    const ancestor = byId.get(ancestorId);
    if (!ancestor) continue;
    if (ancestor.headServerId?.trim() === cleanServerId && ancestor.headSessionKey?.trim() === cleanTo) {
      return true;
    }
    if (ancestor.parentId && !visited.has(ancestor.parentId)) {
      visited.add(ancestor.parentId);
      queue.push(ancestor.parentId);
    }
  }
  return false;
}

/**
 * Bidirectional local org-hierarchy direct messaging predicate:
 * allows parent head -> direct subordinate head OR subordinate head -> parent/ancestor head.
 */
export function isLocalOrgHierarchyDirectPair(
  fromSessionName: string,
  toSessionName: string,
  snapshotOverride?: OrgUnitTreeSnapshot | null,
  expectedServerId?: string | null,
): boolean {
  return (
    isLocalOrgHeadToSubordinateHead(fromSessionName, toSessionName, snapshotOverride, expectedServerId)
    || isLocalOrgSubordinateToAncestorHead(fromSessionName, toSessionName, snapshotOverride, expectedServerId)
  );
}

function shareKeyForProfiles(
  applicable: readonly SessionIdentityProfileMeta[],
  overlayContent = '',
  orgUnitSections?: readonly OrgUnitIdentitySection[],
  orgSubordinates?: OrgSubordinatesPromptSection | null,
  advisoryCouncil?: AdvisoryCouncilPromptSection | null,
): string {
  const ordered = [...applicable].sort((a, b) => (
    (SESSION_IDENTITY_SCOPE_LIST.indexOf(a.scope) - SESSION_IDENTITY_SCOPE_LIST.indexOf(b.scope))
    || (a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0)
  ));
  let key = ordered.map((profile) => `${profile.scope}\0${profile.scopeKey}\0${profile.contentHash}`).join('\n');
  if (orgUnitSections && orgUnitSections.length > 0) {
    const orgPart = orgUnitSections
      .map((sec) => `${sec.id}\0${sec.kind}\0${sec.name}\0${identityPromptHash(sec.content) ?? ''}`)
      .join('\n');
    key = `${key}\n__org_units__\0${orgPart}`;
  }
  if (orgSubordinates) {
    key = `${key}\n__org_subordinates__\0${orgSubordinates.hash}`;
  }
  if (advisoryCouncil) {
    key = `${key}\n__advisory_council__\0${advisoryCouncil.hash}`;
  }
  if (!overlayContent) return key;
  return `${key}\n__overlay__\0${identityPromptHash(overlayContent) ?? ''}`;
}

export function readVerifiedTargetBindingSync(
  session: Pick<IdentitySessionRef, 'name' | 'sessionInstanceId' | 'runtimeEpoch' | 'state' | 'runtime' | 'launchToken'>,
): {
  ok: true;
  binding: SessionTargetAuthorityBinding;
  sharedMachineAuthority?: string;
  effectiveState: string | undefined;
} | { ok: false } {
  const targetName = typeof session.name === 'string' ? session.name.trim() : '';
  if (!targetName) return { ok: false };
  try {
    const stored = getSession(targetName);
    const activeLaunch = session.launchToken ? activeLaunchBindings.get(targetName) : undefined;
    const hasValidLaunchToken = Boolean(
      activeLaunch
      && activeLaunch.launchToken === session.launchToken
      && (!session.sessionInstanceId || activeLaunch.sessionInstanceId === session.sessionInstanceId.trim())
      && (!session.runtimeEpoch || activeLaunch.runtimeEpoch === session.runtimeEpoch.trim())
      && (!stored || !stored.sessionInstanceId || stored.sessionInstanceId === activeLaunch.sessionInstanceId)
      && (!stored || !stored.runtimeEpoch || stored.runtimeEpoch === activeLaunch.runtimeEpoch || (activeLaunch.priorRuntimeEpoch && stored.runtimeEpoch === activeLaunch.priorRuntimeEpoch)),
    );
    if (!hasValidLaunchToken) {
      if (!stored || stored.state === 'stopped' || session.state === 'stopped') {
        return { ok: false };
      }
    } else if (session.state === 'stopped') {
      return { ok: false };
    }
    const instanceId = hasValidLaunchToken
      ? activeLaunch!.sessionInstanceId
      : stored!.sessionInstanceId?.trim();
    const runtimeEpoch = hasValidLaunchToken
      ? activeLaunch!.runtimeEpoch
      : stored!.runtimeEpoch?.trim();
    if (!instanceId || !runtimeEpoch) {
      return { ok: false };
    }
    if (session.sessionInstanceId?.trim() && session.sessionInstanceId.trim() !== instanceId) {
      return { ok: false };
    }
    if (session.runtimeEpoch?.trim() && session.runtimeEpoch.trim() !== runtimeEpoch) {
      return { ok: false };
    }
    let transportRuntime: CanonicalRuntimeAuthorityAdapter | null = session.runtime ?? activeLaunch?.runtime ?? null;
    if (transportRuntime === null && session.runtime === undefined) {
      transportRuntime = liveTransportRuntimeLookup?.(targetName) ?? null;
    }
    const runtimeType = activeLaunch?.runtimeType ?? stored?.runtimeType;
    if (runtimeType === 'transport' && !transportRuntime) {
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
    const actorKind = sma.actorKind ?? 'owner';
    const actorUserId = sma.actorUserId ?? null;
    const authorityDigest = sma.authority ? (identityPromptHash(sma.authority) ?? null) : null;
    return {
      ok: true,
      binding: {
        sessionName: targetName,
        sessionInstanceId: instanceId,
        runtimeEpoch,
        actorKind,
        actorUserId,
        authorityDigest,
      },
      ...(sma.authority ? { sharedMachineAuthority: sma.authority } : {}),
      effectiveState,
    };
  } catch {
    return { ok: false };
  }
}

interface VerifiedSessionTargetContext {
  ok: true;
  sessionName: string;
  projectId: string | null;
  projectName: string | null;
  binding: SessionTargetAuthorityBinding;
  sharedMachineAuthority?: string;
  selector?: AclEpochSelector;
}

async function resolveVerifiedSessionTargetContext(
  session: IdentitySessionRef,
): Promise<VerifiedSessionTargetContext | { ok: false }> {
  const targetName = typeof session.name === 'string' ? session.name.trim() : '';
  if (!targetName) return { ok: false };
  if (session.runtime === undefined && !liveTransportRuntimeLookup) {
    try {
      const { getTransportRuntime } = await import('../agent/session-manager.js');
      registerLiveTransportRuntimeLookup(getTransportRuntime);
    } catch {
      // session-manager unavailable in isolated store tests
    }
  }
  const verified = readVerifiedTargetBindingSync(session);
  if (!verified.ok) return { ok: false };

  const enterpriseId = typeof session.contextNamespace?.enterpriseId === 'string' && session.contextNamespace.enterpriseId.trim()
    ? session.contextNamespace.enterpriseId.trim()
    : undefined;
  const selector = normalizeSelector({
    ...(verified.binding.actorKind === 'participant' && verified.binding.actorUserId
      ? { actorUserId: verified.binding.actorUserId }
      : {}),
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
    binding: verified.binding,
    ...(verified.sharedMachineAuthority ? { sharedMachineAuthority: verified.sharedMachineAuthority } : {}),
    ...(selector ? { selector } : {}),
  };
}

async function resolveAuthorizedEntriesForSessionsAsync(
  sessions: readonly IdentitySessionRef[],
  deps: Pick<IdentityResolverDeps, 'authorizeProtectedIdentityForSessions' | 'fetchAuthorizedCloudDocIds'> = {},
): Promise<{
  entriesBySession: Map<string, ProtectedCloudDocEntry[]>;
  overlayBySession: Map<string, string>;
  proofsBySession: Map<string, IdentityAuthorizationSnapshot>;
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
      proofsBySession: new Map(),
      snapshot: captureIdentityAuthorizationSnapshot(baseSelector),
    };
  }

  const eligibleSessions: Array<{
    session: IdentitySessionRef;
    ctx: VerifiedSessionTargetContext;
    proof: IdentityAuthorizationSnapshot;
    minServerAclEpoch: number;
  }> = [];
  for (const session of sessions) {
    const ctx = await resolveVerifiedSessionTargetContext(session);
    if (!ctx.ok) continue;
    if (!active.authorizedSessionNames && !active.filter) continue;
    if (active.authorizedSessionNames && !active.authorizedSessionNames.has(ctx.sessionName)) continue;
    if (active.filter && !active.filter(session)) continue;
    if (!isOverlayValidForSelector(active, ctx.selector)) continue;
    const perTargetSelector = ctx.selector ?? active.aclSelector ?? baseSelector;
    const proof = captureIdentityAuthorizationSnapshot(perTargetSelector, ctx.binding);
    const minServerAclEpoch = getKnownTargetServerAclEpochWatermark(perTargetSelector, active);
    eligibleSessions.push({ session, ctx, proof, minServerAclEpoch });
  }

  const summarySnapshot = eligibleSessions.length === 1
    ? eligibleSessions[0]!.proof
    : captureIdentityAuthorizationSnapshot(active.aclSelector);

  const isTargetProofStillCurrent = (session: IdentitySessionRef, proof: IdentityAuthorizationSnapshot): boolean => (
    getLiveProtectedUserIdentityOverlay() === active
    && isIdentityAuthorizationSnapshotCurrent(proof, session, { requireConfirmedAuthorization: false })
  );

  const entriesBySession = new Map<string, ProtectedCloudDocEntry[]>();
  const overlayBySession = new Map<string, string>();
  const proofsBySession = new Map<string, IdentityAuthorizationSnapshot>();
  if (eligibleSessions.length === 0) {
    return { entriesBySession, overlayBySession, proofsBySession, snapshot: summarySnapshot };
  }

  const withConfirmedAuthorization = (
    proof: IdentityAuthorizationSnapshot,
    confirmed: ConfirmedTargetAuthorizationResult,
  ): IdentityAuthorizationSnapshot => ({
    ...proof,
    confirmedTargetAuthorization: confirmed,
  });

  if (deps.authorizeProtectedIdentityForSessions) {
    const batchDecision = await deps.authorizeProtectedIdentityForSessions({
      sessions: eligibleSessions.map((item) => item.session),
      candidateDocIds: active.candidateDocIds,
    }).catch(() => null);
    if (!batchDecision) {
      return { entriesBySession, overlayBySession, proofsBySession, snapshot: summarySnapshot };
    }
    for (const { session, ctx, proof, minServerAclEpoch } of eligibleSessions) {
      if (!isTargetProofStillCurrent(session, proof)) continue;
      const targetAuth = batchDecision.get(ctx.sessionName);
      if (!targetAuth || !targetAuth.authorized || targetAuth.allowedDocIds.size === 0) continue;
      const kept = filterProtectedEntriesByAuthorizedDocs(active.entries, targetAuth.allowedDocIds);
      const rendered = renderProtectedCloudDocEntries(kept);
      if (kept.length > 0 && rendered) {
        entriesBySession.set(ctx.sessionName, kept);
        overlayBySession.set(ctx.sessionName, rendered);
        proofsBySession.set(ctx.sessionName, withConfirmedAuthorization(proof, {
          serverId: 'override',
          sessionName: ctx.binding.sessionName,
          sessionInstanceId: ctx.binding.sessionInstanceId,
          runtimeEpoch: ctx.binding.runtimeEpoch,
          actorKind: ctx.binding.actorKind,
          actorUserId: ctx.binding.actorUserId ?? 'owner-local',
          aclEpoch: Math.max(proof.aclEpoch, minServerAclEpoch),
          allowedDocIds: [...targetAuth.allowedDocIds],
        }));
      }
    }
    const singleProof = eligibleSessions.length === 1
      ? proofsBySession.get(eligibleSessions[0]!.ctx.sessionName)
      : undefined;
    return { entriesBySession, overlayBySession, proofsBySession, snapshot: singleProof ?? summarySnapshot };
  }

  if (deps.fetchAuthorizedCloudDocIds) {
    await Promise.all(eligibleSessions.map(async ({ session, ctx, proof, minServerAclEpoch }) => {
      const allowedDocs = await deps.fetchAuthorizedCloudDocIds!(session).catch(() => null);
      if (!allowedDocs || allowedDocs.size === 0 || !isTargetProofStillCurrent(session, proof)) return;
      const kept = filterProtectedEntriesByAuthorizedDocs(active.entries, allowedDocs);
      const rendered = renderProtectedCloudDocEntries(kept);
      if (kept.length > 0 && rendered) {
        entriesBySession.set(ctx.sessionName, kept);
        overlayBySession.set(ctx.sessionName, rendered);
        proofsBySession.set(ctx.sessionName, withConfirmedAuthorization(proof, {
          serverId: 'override',
          sessionName: ctx.binding.sessionName,
          sessionInstanceId: ctx.binding.sessionInstanceId,
          runtimeEpoch: ctx.binding.runtimeEpoch,
          actorKind: ctx.binding.actorKind,
          actorUserId: ctx.binding.actorUserId ?? 'owner-local',
          aclEpoch: Math.max(proof.aclEpoch, minServerAclEpoch),
          allowedDocIds: [...allowedDocs],
        }));
      }
    }));
    const singleProof = eligibleSessions.length === 1
      ? proofsBySession.get(eligibleSessions[0]!.ctx.sessionName)
      : undefined;
    return { entriesBySession, overlayBySession, proofsBySession, snapshot: singleProof ?? summarySnapshot };
  }

  let creds: Awaited<ReturnType<typeof import('./cloud-docs-mcp-deps.js').loadCloudDocsDaemonCredential>>;
  try {
    const { loadCloudDocsDaemonCredential } = await import('./cloud-docs-mcp-deps.js');
    creds = await loadCloudDocsDaemonCredential();
  } catch {
    creds = null;
  }
  if (!creds?.serverUrl || !creds.serverId || !creds.token) {
    return { entriesBySession, overlayBySession, proofsBySession, snapshot: summarySnapshot };
  }

  // Group eligible sessions by operational authority token so every distinct actor gets
  // an isolated batch authorization call and matching sessions coalesce cleanly.
  const buckets = new Map<string, Array<{
    session: IdentitySessionRef;
    ctx: VerifiedSessionTargetContext;
    proof: IdentityAuthorizationSnapshot;
    minServerAclEpoch: number;
  }>>();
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
    const distinctSelectors = new Set(bucketItems.map((b) => JSON.stringify(b.proof.selector ?? null)));
    const bucketSelector = distinctSelectors.size === 1
      ? bucketItems[0]!.proof.selector
      : active.aclSelector;
    const acl = createSharedMemoryAclSignal(bucketSelector);
    try {
      const { fetchCloudDocIdentityAuthorizations } = await import('./cloud-docs-mcp-client.js');
      const targetsPayload: CloudDocIdentityAuthorizationTarget[] = bucketItems.map(({ ctx }) => ({
        sessionName: ctx.sessionName,
        sessionInstanceId: ctx.binding.sessionInstanceId,
        runtimeEpoch: ctx.binding.runtimeEpoch,
        actorKind: ctx.binding.actorKind,
        actorUserId: ctx.binding.actorUserId,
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
      if (!res || acl.signal.aborted) return;
      if (typeof res.aclEpoch === 'number' && res.aclEpoch < active.aclEpoch) return;

      const globalAllowedDocs = new Set(res.allowedDocIds.filter(Boolean));
      const responseTargets = Array.isArray(res.targets) ? res.targets : [];

      for (const { session, ctx, proof, minServerAclEpoch } of bucketItems) {
        if (!isTargetProofStillCurrent(session, proof)) continue;
        const requiredTargetAclEpoch = Math.max(
          minServerAclEpoch,
          getKnownTargetServerAclEpochWatermark(proof.selector, active, {
            serverId: creds.serverId,
            binding: ctx.binding,
          }),
        );
        // Require complete strict server-confirmed per-target result (server, session, instance, epoch, actor, aclEpoch, allowedDocIds).
        const matchedTarget = responseTargets.find((entry) => (
          entry
          && entry.authorized === true
          && typeof entry.serverId === 'string'
          && entry.serverId === creds.serverId
          && entry.sessionName === ctx.binding.sessionName
          && entry.sessionInstanceId === ctx.binding.sessionInstanceId
          && entry.runtimeEpoch === ctx.binding.runtimeEpoch
          && entry.actorKind === ctx.binding.actorKind
          && typeof entry.actorUserId === 'string'
          && entry.actorUserId.trim().length > 0
          && (
            ctx.binding.actorKind === 'participant'
              ? (Boolean(ctx.binding.actorUserId) && entry.actorUserId === ctx.binding.actorUserId)
              : (ctx.binding.actorUserId === null || entry.actorUserId === ctx.binding.actorUserId)
          )
          && typeof entry.aclEpoch === 'number'
          && Number.isFinite(entry.aclEpoch)
          && entry.aclEpoch >= requiredTargetAclEpoch
          && (typeof res.aclEpoch !== 'number' || entry.aclEpoch === res.aclEpoch)
          && Array.isArray(entry.allowedDocIds)
        ));
        if (!matchedTarget) continue;
        recordConfirmedTargetServerAclWatermark(
          matchedTarget.serverId!,
          ctx.binding,
          matchedTarget.aclEpoch!,
          proof.selector,
        );
        const allowedForTarget = new Set(
          matchedTarget.allowedDocIds.filter((id) => globalAllowedDocs.has(id)),
        );
        if (allowedForTarget.size === 0) continue;
        const kept = filterProtectedEntriesByAuthorizedDocs(active.entries, allowedForTarget);
        const rendered = renderProtectedCloudDocEntries(kept);
        if (kept.length > 0 && rendered) {
          entriesBySession.set(ctx.sessionName, kept);
          overlayBySession.set(ctx.sessionName, rendered);
          proofsBySession.set(ctx.sessionName, withConfirmedAuthorization(proof, {
            serverId: matchedTarget.serverId!,
            sessionName: matchedTarget.sessionName,
            sessionInstanceId: matchedTarget.sessionInstanceId!,
            runtimeEpoch: matchedTarget.runtimeEpoch!,
            actorKind: matchedTarget.actorKind!,
            actorUserId: matchedTarget.actorUserId!,
            aclEpoch: matchedTarget.aclEpoch!,
            allowedDocIds: [...allowedForTarget],
          }));
        }
      }
    } catch {
      // Fail closed on HTTP/transport error -> plain identity only.
    } finally {
      acl.cleanup();
    }
  }));

  const singleProof = eligibleSessions.length === 1
    ? proofsBySession.get(eligibleSessions[0]!.ctx.sessionName)
    : undefined;
  return { entriesBySession, overlayBySession, proofsBySession, snapshot: singleProof ?? summarySnapshot };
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
  proof?: IdentityAuthorizationSnapshot;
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
  const { entriesBySession, overlayBySession, proofsBySession, snapshot } = await resolveAuthorizedEntriesForSessionsAsync([session], deps);
  const sessionKey = session.name.trim();
  const targetProof = proofsBySession.get(sessionKey);
  const proofCurrent = Boolean(targetProof && isIdentityAuthorizationSnapshotCurrent(targetProof, session));
  const authorizedOverlay = proofCurrent ? (overlayBySession.get(sessionKey) ?? '') : '';
  const keptEntries = proofCurrent ? (entriesBySession.get(sessionKey) ?? []) : [];
  const combined = [plainPrompt ?? '', authorizedOverlay].filter((part) => part.trim().length > 0).join('\n\n').trim();
  const effectivePrompt = combined.length > 0 ? combined : undefined;
  return {
    prompt: effectivePrompt,
    plainPrompt,
    hash: identityPromptHash(effectivePrompt),
    plainHash,
    protectedParts: keptEntries,
    snapshot: proofCurrent && targetProof ? targetProof : snapshot,
    ...(proofCurrent && targetProof ? { proof: targetProof } : {}),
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
  groupOrgUnits?: ReadonlyMap<string, OrgUnitIdentitySection[]>,
  groupOrgSubordinates?: ReadonlyMap<string, OrgSubordinatesPromptSection | null>,
  groupAdvisoryCouncil?: ReadonlyMap<string, AdvisoryCouncilPromptSection | null>,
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
    const orgUnitSections = groupOrgUnits?.get(shareKey);
    const subSection = groupOrgSubordinates?.get(shareKey);
    const councilSection = groupAdvisoryCouncil?.get(shareKey);
    const extraOrgBlocks = buildExtraOrgBlocks(subSection, councilSection);
    const plainPrompt = renderSessionIdentityProfiles(plainProfiles, orgUnitSections, extraOrgBlocks);
    const plainResolved: ResolvedIdentity = { prompt: plainPrompt, hash: identityPromptHash(plainPrompt) };
    plainRendered.set(shareKey, plainResolved);

    const overlayContent = groupOverlays?.get(shareKey) ?? '';
    const prompt = overlayContent
      ? renderSessionIdentityProfiles(applyOverlayToProfiles(plainProfiles, overlayContent), orgUnitSections, extraOrgBlocks)
      : plainPrompt;
    const resolved: ResolvedIdentity = { prompt, hash: identityPromptHash(prompt) };
    rendered.set(shareKey, resolved);
    if (cacheAllowed) {
      setCachedShareHash(shareKey, resolved.hash);
    }
  }
  return { rendered, plainRendered, inconsistentShareKeys };
}

function filterCurrentOverlaysBySession(
  entries: readonly SessionWithResolvedKeys<IdentitySessionRef>[],
  overlayBySession: ReadonlyMap<string, string>,
  entriesBySession: ReadonlyMap<string, ProtectedCloudDocEntry[]>,
  proofsBySession: ReadonlyMap<string, IdentityAuthorizationSnapshot>,
): {
  overlays: Map<string, string>;
  entriesBySession: Map<string, ProtectedCloudDocEntry[]>;
  proofsBySession: Map<string, IdentityAuthorizationSnapshot>;
  hadStaleProof: boolean;
} {
  const overlays = new Map<string, string>();
  const keptEntries = new Map<string, ProtectedCloudDocEntry[]>();
  const keptProofs = new Map<string, IdentityAuthorizationSnapshot>();
  let hadStaleProof = false;
  for (const { session } of entries) {
    const proof = proofsBySession.get(session.name);
    if (!proof) continue;
    if (!isIdentityAuthorizationSnapshotCurrent(proof, session)) {
      hadStaleProof = true;
      continue;
    }
    const overlay = overlayBySession.get(session.name);
    const docs = entriesBySession.get(session.name);
    if (overlay && docs && docs.length > 0) {
      overlays.set(session.name, overlay);
      keptEntries.set(session.name, docs);
      keptProofs.set(session.name, proof);
    }
  }
  return { overlays, entriesBySession: keptEntries, proofsBySession: keptProofs, hadStaleProof };
}

function evaluateDriftPlan(
  entries: readonly SessionWithResolvedKeys<IdentityDriftSessionRef>[],
  metadata: readonly SessionIdentityProfileMeta[],
  serverId: string,
  overlayBySession: ReadonlyMap<string, string>,
  proofsBySession: ReadonlyMap<string, IdentityAuthorizationSnapshot>,
  entriesBySession: ReadonlyMap<string, ProtectedCloudDocEntry[]>,
  orgUnitsSnapshot: OrgUnitTreeSnapshot | null,
  deps: Pick<IdentityResolverDeps, 'getSession'> = {},
): {
  candidates: Array<{ session: IdentityDriftSessionRef; shareKey: string }>;
  groupsToLoad: Map<string, SessionIdentityProfileMeta[]>;
  groupOverlays: Map<string, string>;
  groupOrgUnits: Map<string, OrgUnitIdentitySection[]>;
  groupOrgSubordinates: Map<string, OrgSubordinatesPromptSection | null>;
  groupAdvisoryCouncil: Map<string, AdvisoryCouncilPromptSection | null>;
  emptyDrifted: Array<{ name: string; resolved: ResolvedIdentity; plainResolved: ResolvedIdentity }>;
} {
  const candidates: Array<{ session: IdentityDriftSessionRef; shareKey: string }> = [];
  const groupsToLoad = new Map<string, SessionIdentityProfileMeta[]>();
  const groupOverlays = new Map<string, string>();
  const groupOrgUnits = new Map<string, OrgUnitIdentitySection[]>();
  const groupOrgSubordinates = new Map<string, OrgSubordinatesPromptSection | null>();
  const groupAdvisoryCouncil = new Map<string, AdvisoryCouncilPromptSection | null>();
  const emptyDrifted: Array<{ name: string; resolved: ResolvedIdentity; plainResolved: ResolvedIdentity }> = [];

  for (const { session, pairTaskId } of entries) {
    const applicable = profilesForSession(metadata, session, serverId, pairTaskId);
    const orgUnitSections = resolveOrgUnitSectionsForSession(orgUnitsSnapshot, session, serverId);
    const orgSubordinates = resolveOrgSubordinatesForSession(orgUnitsSnapshot, session, serverId);
    const advisoryCouncil = resolveAdvisoryCouncilForSession(session, deps);
    const overlayContent = overlayBySession.get(session.name) ?? '';
    const shareKey = shareKeyForProfiles(applicable, overlayContent, orgUnitSections, orgSubordinates, advisoryCouncil);
    const cached = getCachedShareHash(shareKey);
    const hasProtected = (entriesBySession.get(session.name)?.length ?? 0) > 0;
    const isEmpty = applicable.length === 0 && !overlayContent && orgUnitSections.length === 0 && !orgSubordinates && !advisoryCouncil;
    const proofChanged = hasSessionIdentityProofChanged(
      session.name,
      proofsBySession.get(session.name),
      hasProtected,
      cached.hit ? cached.hash : (isEmpty ? undefined : null),
    );
    if (cached.hit && !overlayContent && session.appliedIdentityHash === cached.hash && !proofChanged) {
      continue;
    }
    if (isEmpty) {
      setCachedShareHash(shareKey, undefined);
      if (session.appliedIdentityHash !== undefined || proofChanged) {
        const empty = { prompt: undefined, hash: undefined };
        emptyDrifted.push({ name: session.name, resolved: empty, plainResolved: empty });
      }
      continue;
    }
    candidates.push({ session, shareKey });
    if (!groupsToLoad.has(shareKey)) {
      groupsToLoad.set(shareKey, applicable);
      groupOverlays.set(shareKey, overlayContent);
      groupOrgUnits.set(shareKey, orgUnitSections);
      groupOrgSubordinates.set(shareKey, orgSubordinates);
      groupAdvisoryCouncil.set(shareKey, advisoryCouncil);
    }
  }
  return { candidates, groupsToLoad, groupOverlays, groupOrgUnits, groupOrgSubordinates, groupAdvisoryCouncil, emptyDrifted };
}

function finalizeDriftedMap(
  emptyDrifted: ReadonlyArray<{ name: string; resolved: ResolvedIdentity; plainResolved: ResolvedIdentity }>,
  candidates: ReadonlyArray<{ session: IdentityDriftSessionRef; shareKey: string }>,
  rendered: ReadonlyMap<string, ResolvedIdentity>,
  plainRendered: ReadonlyMap<string, ResolvedIdentity>,
  entriesBySession: ReadonlyMap<string, ProtectedCloudDocEntry[]>,
  proofsBySession: ReadonlyMap<string, IdentityAuthorizationSnapshot>,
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
    if (!resolved) continue;
    const parts = entriesBySession.get(session.name) ?? [];
    const proof = proofsBySession.get(session.name);
    const proofChanged = hasSessionIdentityProofChanged(session.name, proof, parts.length > 0, resolved.hash);
    if (session.appliedIdentityHash !== resolved.hash || proofChanged) {
      drifted.set(session.name, resolved);
      details.set(session.name, {
        ...resolved,
        plainPrompt: plainResolved?.prompt,
        plainHash: plainResolved?.hash,
        protectedParts: parts,
        ...(proof ? { proof } : {}),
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
  proofsBySession: Map<string, IdentityAuthorizationSnapshot>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  const sessions = entries.map((e) => e.session);
  const { entriesBySession, overlayBySession, proofsBySession, snapshot } = await resolveAuthorizedEntriesForSessionsAsync(sessions, deps);
  const filtered = filterCurrentOverlaysBySession(entries, overlayBySession, entriesBySession, proofsBySession);
  if (filtered.hadStaleProof) {
    shareKeyHashCache.clear();
    if (retryOnDrift && getLiveProtectedUserIdentityOverlay()) {
      return resolveOverlaysForEntries(entries, deps, false);
    }
  }
  return {
    overlays: filtered.overlays,
    entriesBySession: filtered.entriesBySession,
    proofsBySession: filtered.proofsBySession,
    snapshot,
  };
}

export async function resolveEffectiveIdentitiesWithSnapshot(
  sessions: readonly IdentitySessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<{
  identities: Map<string, ResolvedIdentity>;
  details: Map<string, ResolvedIdentityDetails>;
  proofs: Map<string, IdentityAuthorizationSnapshot>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  const orgUnitsSnapshot = loadOrgUnitsSnapshotForResolver(deps);
  if (deps.listProfiles) {
    const [profiles, { serverId, entries }] = await Promise.all([
      deps.listProfiles(),
      resolveAllSessionKeys(sessions, deps),
    ]);
    const overlayState = await resolveOverlaysForEntries(entries, deps);
    const currentOverlays = filterCurrentOverlaysBySession(
      entries,
      overlayState.overlays,
      overlayState.entriesBySession,
      overlayState.proofsBySession,
    );
    const rendered = new Map<string, ResolvedIdentity>();
    const plainRendered = new Map<string, ResolvedIdentity>();
    const out = new Map<string, ResolvedIdentity>();
    const details = new Map<string, ResolvedIdentityDetails>();
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(profiles, session, serverId, pairTaskId);
      const orgUnitSections = resolveOrgUnitSectionsForSession(orgUnitsSnapshot, session, serverId);
      const orgSubordinates = resolveOrgSubordinatesForSession(orgUnitsSnapshot, session, serverId);
      const advisoryCouncil = resolveAdvisoryCouncilForSession(session, deps);
      const extraOrgBlocks = buildExtraOrgBlocks(orgSubordinates, advisoryCouncil);
      const plainProfiles = sanitizeProfilesAtReadBoundary(applicable);
      const baseKey = shareKeyForProfiles(applicable, '', orgUnitSections, orgSubordinates, advisoryCouncil);
      let plainResolved = plainRendered.get(baseKey);
      if (!plainResolved) {
        const plainPrompt = renderSessionIdentityProfiles(plainProfiles, orgUnitSections, extraOrgBlocks);
        plainResolved = { prompt: plainPrompt, hash: identityPromptHash(plainPrompt) };
        plainRendered.set(baseKey, plainResolved);
      }

      const overlayContent = currentOverlays.overlays.get(session.name) ?? '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent, orgUnitSections, orgSubordinates, advisoryCouncil);
      let resolved = rendered.get(shareKey);
      if (!resolved) {
        const prompt = overlayContent
          ? renderSessionIdentityProfiles(applyOverlayToProfiles(plainProfiles, overlayContent), orgUnitSections, extraOrgBlocks)
          : plainResolved.prompt;
        resolved = { prompt, hash: identityPromptHash(prompt) };
        rendered.set(shareKey, resolved);
      }
      const proof = currentOverlays.proofsBySession.get(session.name);
      out.set(session.name, resolved);
      details.set(session.name, {
        ...resolved,
        plainPrompt: plainResolved.prompt,
        plainHash: plainResolved.hash,
        protectedParts: currentOverlays.entriesBySession.get(session.name) ?? [],
        ...(proof ? { proof } : {}),
      });
    }
    return {
      identities: out,
      details,
      proofs: currentOverlays.proofsBySession,
      snapshot: overlayState.snapshot,
    };
  }

  const { serverId, entries } = await resolveAllSessionKeys(sessions, deps);
  const overlayState = await resolveOverlaysForEntries(entries, deps);

  const buildGroups = (
    metadata: readonly SessionIdentityProfileMeta[],
    overlays: ReadonlyMap<string, string>,
  ) => {
    const groups = new Map<string, SessionIdentityProfileMeta[]>();
    const groupOverlays = new Map<string, string>();
    const groupOrgUnits = new Map<string, OrgUnitIdentitySection[]>();
    const groupOrgSubordinates = new Map<string, OrgSubordinatesPromptSection | null>();
    const groupAdvisoryCouncil = new Map<string, AdvisoryCouncilPromptSection | null>();
    const sessionShareKeys: Array<{ session: IdentitySessionRef; shareKey: string }> = [];
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(metadata, session, serverId, pairTaskId);
      const orgUnitSections = resolveOrgUnitSectionsForSession(orgUnitsSnapshot, session, serverId);
      const orgSubordinates = resolveOrgSubordinatesForSession(orgUnitsSnapshot, session, serverId);
      const advisoryCouncil = resolveAdvisoryCouncilForSession(session, deps);
      const overlayContent = overlays.get(session.name) ?? '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent, orgUnitSections, orgSubordinates, advisoryCouncil);
      sessionShareKeys.push({ session, shareKey });
      if (!groups.has(shareKey)) {
        groups.set(shareKey, applicable);
        groupOverlays.set(shareKey, overlayContent);
        groupOrgUnits.set(shareKey, orgUnitSections);
        groupOrgSubordinates.set(shareKey, orgSubordinates);
        groupAdvisoryCouncil.set(shareKey, advisoryCouncil);
      }
    }
    return { groups, groupOverlays, groupOrgUnits, groupOrgSubordinates, groupAdvisoryCouncil, sessionShareKeys };
  };

  const materializeStoreResult = (
    metadata: readonly SessionIdentityProfileMeta[],
    getFetched: (keys: SessionIdentityProfileKey[]) => Promise<readonly SessionIdentityProfile[]> | readonly SessionIdentityProfile[],
  ) => {
    const finish = (
      fetched: readonly SessionIdentityProfile[],
      initialOverlays: ReturnType<typeof filterCurrentOverlaysBySession>,
      initialGroups: ReturnType<typeof buildGroups>,
    ) => {
      const postOverlays = filterCurrentOverlaysBySession(
        entries,
        initialOverlays.overlays,
        initialOverlays.entriesBySession,
        initialOverlays.proofsBySession,
      );
      let activeGroups = initialGroups;
      if (postOverlays.hadStaleProof) {
        shareKeyHashCache.clear();
        activeGroups = buildGroups(metadata, postOverlays.overlays);
      }
      const { rendered, plainRendered, inconsistentShareKeys } = assembleConsistentGroups(
        activeGroups.groups,
        fetched,
        activeGroups.groupOverlays,
        !postOverlays.hadStaleProof,
        activeGroups.groupOrgUnits,
        activeGroups.groupOrgSubordinates,
        activeGroups.groupAdvisoryCouncil,
      );
      if (inconsistentShareKeys.size > 0) {
        return null;
      }
      const out = new Map<string, ResolvedIdentity>();
      const details = new Map<string, ResolvedIdentityDetails>();
      for (const { session, shareKey } of activeGroups.sessionShareKeys) {
        const resolved = rendered.get(shareKey);
        const plainResolved = plainRendered.get(shareKey);
        if (resolved) {
          const proof = postOverlays.proofsBySession.get(session.name);
          out.set(session.name, resolved);
          details.set(session.name, {
            ...resolved,
            plainPrompt: plainResolved?.prompt,
            plainHash: plainResolved?.hash,
            protectedParts: postOverlays.entriesBySession.get(session.name) ?? [],
            ...(proof ? { proof } : {}),
          });
        }
      }
      return {
        identities: out,
        details,
        proofs: postOverlays.proofsBySession,
        snapshot: postOverlays.proofsBySession.size === 1
          ? [...postOverlays.proofsBySession.values()][0]!
          : overlayState.snapshot,
      };
    };
    return { finish, getFetched };
  };

  if (!deps.listMetadata && !deps.getProfilesByKeys) {
    return withLocalSessionIdentityReadSnapshot((reader) => {
      const metadata = reader.listMetadata();
      const initialOverlays = filterCurrentOverlaysBySession(
        entries,
        overlayState.overlays,
        overlayState.entriesBySession,
        overlayState.proofsBySession,
      );
      const initialGroups = buildGroups(metadata, initialOverlays.overlays);
      const keys = collectGroupKeys(initialGroups.groups);
      const fetched = keys.length > 0 ? reader.getProfilesByKeys(keys) : [];
      const result = materializeStoreResult(metadata, () => fetched).finish(fetched, initialOverlays, initialGroups);
      if (!result) throw new Error('identity_store_snapshot_inconsistent');
      return result;
    });
  }

  const listMetadataFn = deps.listMetadata ?? listLocalSessionIdentityMetadata;
  const getByKeysFn = deps.getProfilesByKeys ?? getLocalSessionIdentityProfilesByKeys;
  for (let attempt = 1; attempt <= MAX_SPLIT_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const metadata = await listMetadataFn();
    const initialOverlays = filterCurrentOverlaysBySession(
      entries,
      overlayState.overlays,
      overlayState.entriesBySession,
      overlayState.proofsBySession,
    );
    const initialGroups = buildGroups(metadata, initialOverlays.overlays);
    const keys = collectGroupKeys(initialGroups.groups);
    const fetched = keys.length > 0 ? await getByKeysFn(keys) : [];
    const result = materializeStoreResult(metadata, () => fetched).finish(fetched, initialOverlays, initialGroups);
    if (result) return result;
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
  proofs: Map<string, IdentityAuthorizationSnapshot>;
  snapshot: IdentityAuthorizationSnapshot;
}> {
  const orgUnitsSnapshot = loadOrgUnitsSnapshotForResolver(deps);
  if (deps.listProfiles) {
    const [profiles, { serverId, entries }] = await Promise.all([
      deps.listProfiles(),
      resolveAllSessionKeys(sessions, deps),
    ]);
    const overlayState = await resolveOverlaysForEntries(entries, deps);
    const currentOverlays = filterCurrentOverlaysBySession(
      entries,
      overlayState.overlays,
      overlayState.entriesBySession,
      overlayState.proofsBySession,
    );
    const rendered = new Map<string, ResolvedIdentity>();
    const plainRendered = new Map<string, ResolvedIdentity>();
    const out = new Map<string, ResolvedIdentity>();
    const details = new Map<string, ResolvedIdentityDetails>();
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(profiles, session, serverId, pairTaskId);
      const orgUnitSections = resolveOrgUnitSectionsForSession(orgUnitsSnapshot, session, serverId);
      const orgSubordinates = resolveOrgSubordinatesForSession(orgUnitsSnapshot, session, serverId);
      const advisoryCouncil = resolveAdvisoryCouncilForSession(session, deps);
      const extraOrgBlocks = buildExtraOrgBlocks(orgSubordinates, advisoryCouncil);
      const plainProfiles = sanitizeProfilesAtReadBoundary(applicable);
      const baseKey = shareKeyForProfiles(applicable, '', orgUnitSections, orgSubordinates, advisoryCouncil);
      let plainResolved = plainRendered.get(baseKey);
      if (!plainResolved) {
        const plainPrompt = renderSessionIdentityProfiles(plainProfiles, orgUnitSections, extraOrgBlocks);
        plainResolved = { prompt: plainPrompt, hash: identityPromptHash(plainPrompt) };
        plainRendered.set(baseKey, plainResolved);
      }

      const overlayContent = currentOverlays.overlays.get(session.name) ?? '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent, orgUnitSections, orgSubordinates, advisoryCouncil);
      let resolved = rendered.get(shareKey);
      if (!resolved) {
        const prompt = overlayContent
          ? renderSessionIdentityProfiles(applyOverlayToProfiles(plainProfiles, overlayContent), orgUnitSections, extraOrgBlocks)
          : plainResolved.prompt;
        resolved = { prompt, hash: identityPromptHash(prompt) };
        rendered.set(shareKey, resolved);
      }
      const parts = currentOverlays.entriesBySession.get(session.name) ?? [];
      const proof = currentOverlays.proofsBySession.get(session.name);
      const proofChanged = hasSessionIdentityProofChanged(session.name, proof, parts.length > 0, resolved.hash);
      if (session.appliedIdentityHash !== resolved.hash || proofChanged) {
        out.set(session.name, resolved);
        details.set(session.name, {
          ...resolved,
          plainPrompt: plainResolved.prompt,
          plainHash: plainResolved.hash,
          protectedParts: parts,
          ...(proof ? { proof } : {}),
        });
      }
    }
    return {
      drifted: out,
      details,
      proofs: currentOverlays.proofsBySession,
      snapshot: overlayState.snapshot,
    };
  }

  const { serverId, entries } = await resolveAllSessionKeys(sessions, deps);
  const overlayState = await resolveOverlaysForEntries(entries, deps);

  const buildDriftRunner = (metadata: readonly SessionIdentityProfileMeta[]) => {
    const initialOverlays = filterCurrentOverlaysBySession(
      entries,
      overlayState.overlays,
      overlayState.entriesBySession,
      overlayState.proofsBySession,
    );
    const plan = evaluateDriftPlan(
      entries,
      metadata,
      serverId,
      initialOverlays.overlays,
      initialOverlays.proofsBySession,
      initialOverlays.entriesBySession,
      orgUnitsSnapshot,
      deps,
    );
    const keys = collectGroupKeys(plan.groupsToLoad);
    const runWithFetched = (fetched: readonly SessionIdentityProfile[]) => {
      const postOverlays = filterCurrentOverlaysBySession(
        entries,
        initialOverlays.overlays,
        initialOverlays.entriesBySession,
        initialOverlays.proofsBySession,
      );
      let activePlan = plan;
      if (postOverlays.hadStaleProof) {
        shareKeyHashCache.clear();
        activePlan = evaluateDriftPlan(
          entries,
          metadata,
          serverId,
          postOverlays.overlays,
          postOverlays.proofsBySession,
          postOverlays.entriesBySession,
          orgUnitsSnapshot,
          deps,
        );
      }
      const { rendered, plainRendered, inconsistentShareKeys } = assembleConsistentGroups(
        activePlan.groupsToLoad,
        fetched,
        activePlan.groupOverlays,
        !postOverlays.hadStaleProof,
        activePlan.groupOrgUnits,
        activePlan.groupOrgSubordinates,
        activePlan.groupAdvisoryCouncil,
      );
      if (inconsistentShareKeys.size > 0) {
        return {
          drifted: new Map<string, ResolvedIdentity>(),
          details: new Map<string, ResolvedIdentityDetails>(),
          proofs: new Map<string, IdentityAuthorizationSnapshot>(),
          snapshot: overlayState.snapshot,
          inconsistent: true,
        };
      }
      const finalized = finalizeDriftedMap(
        activePlan.emptyDrifted,
        activePlan.candidates,
        rendered,
        plainRendered,
        postOverlays.entriesBySession,
        postOverlays.proofsBySession,
      );
      return {
        ...finalized,
        proofs: postOverlays.proofsBySession,
        snapshot: postOverlays.proofsBySession.size === 1
          ? [...postOverlays.proofsBySession.values()][0]!
          : overlayState.snapshot,
        inconsistent: false,
      };
    };
    return { plan, initialOverlays, keys, runWithFetched };
  };

  if (!deps.listMetadata && !deps.getProfilesByKeys) {
    return withLocalSessionIdentityReadSnapshot((reader) => {
      const metadata = reader.listMetadata();
      const { plan, initialOverlays, keys, runWithFetched } = buildDriftRunner(metadata);
      if (plan.candidates.length === 0) {
        const finalized = finalizeDriftedMap(plan.emptyDrifted, plan.candidates, new Map(), new Map(), new Map(), new Map());
        return {
          ...finalized,
          proofs: initialOverlays.proofsBySession,
          snapshot: overlayState.snapshot,
        };
      }
      const fetched = keys.length > 0 ? reader.getProfilesByKeys(keys) : [];
      const res = runWithFetched(fetched);
      return {
        drifted: res.drifted,
        details: res.details,
        proofs: res.proofs,
        snapshot: res.snapshot,
      };
    });
  }

  const listMetadataFn = deps.listMetadata ?? listLocalSessionIdentityMetadata;
  const getByKeysFn = deps.getProfilesByKeys ?? getLocalSessionIdentityProfilesByKeys;
  for (let attempt = 1; attempt <= MAX_SPLIT_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const metadata = await listMetadataFn();
    const { plan, initialOverlays, keys, runWithFetched } = buildDriftRunner(metadata);
    if (plan.candidates.length === 0) {
      const finalized = finalizeDriftedMap(plan.emptyDrifted, plan.candidates, new Map(), new Map(), new Map(), new Map());
      return {
        ...finalized,
        proofs: initialOverlays.proofsBySession,
        snapshot: overlayState.snapshot,
      };
    }
    const fetched = keys.length > 0 ? await getByKeysFn(keys) : [];
    const res = runWithFetched(fetched);
    if (!res.inconsistent || attempt === MAX_SPLIT_CONSISTENCY_ATTEMPTS) {
      return {
        drifted: res.drifted,
        details: res.details,
        proofs: res.proofs,
        snapshot: res.snapshot,
      };
    }
  }
  return {
    drifted: new Map(),
    details: new Map(),
    proofs: new Map(),
    snapshot: overlayState.snapshot,
  };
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
  proof?: IdentityAuthorizationSnapshot;
}> {
  try {
    const { details, proofs, snapshot } = await resolveEffectiveIdentitiesWithSnapshot([session], deps);
    const entry = details.get(session.name);
    const proof = entry?.proof ?? proofs.get(session.name);
    return {
      prompt: entry?.prompt,
      plainPrompt: entry?.plainPrompt,
      hash: entry?.hash,
      plainHash: entry?.plainHash,
      protectedParts: entry?.protectedParts ?? [],
      snapshot: proof ?? snapshot,
      ...(proof ? { proof } : {}),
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
