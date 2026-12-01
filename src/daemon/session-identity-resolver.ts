import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SCOPE_LIST,
  renderSessionIdentityProfiles,
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  type SessionIdentityProfile,
} from '../../shared/session-identity.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import { incrementCounter } from '../util/metrics.js';
import logger from '../util/logger.js';
import {
  extractCloudDocIdsFromText,
  getLocalSessionIdentityProfilesByKeys,
  listLocalSessionIdentityMetadata,
  PROTECTED_CLOUD_DOC_SECTION_HEADING_RE,
  putLocalSessionIdentityProfile,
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
} from './shared-context-acl-state.js';

export interface ProtectedUserIdentityOverlay {
  content: string;
  aclEpoch?: number;
  authorizedSessionNames?: ReadonlySet<string> | null;
  filter?: (session: IdentitySessionRef) => boolean;
}

export interface IdentityAuthorizationSnapshot {
  aclEpoch: number;
  aclInvalidationSeq: number;
  overlayGeneration: number;
  crossProcessToken: string;
}

interface ActiveProtectedOverlay extends ProtectedUserIdentityOverlay {
  content: string;
  aclEpoch: number;
  aclInvalidationSeq: number;
  crossProcessToken: string;
}

let liveProtectedUserIdentityOverlay: ActiveProtectedOverlay | null = null;
let liveProtectedOverlayGeneration = 0;
let aclInvalidationSeq = 0;
let lastKnownEffectiveAclEpoch = 0;

export function getLiveProtectedOverlayGeneration(): number {
  return liveProtectedOverlayGeneration;
}

export function getAclInvalidationSeq(): number {
  return aclInvalidationSeq;
}

export function getLastKnownEffectiveAclEpoch(): number {
  return lastKnownEffectiveAclEpoch;
}

const handleAclInvalidated = (epoch: number) => {
  aclInvalidationSeq += 1;
  if (typeof epoch === 'number' && Number.isFinite(epoch) && epoch > lastKnownEffectiveAclEpoch) {
    lastKnownEffectiveAclEpoch = epoch;
  }
  setLiveProtectedUserIdentityOverlay(null);
};

function ensureAclInvalidationSubscription(): void {
  // Re-add the same function ref idempotently so test resets of aclState never leave the resolver unsubscribed.
  onSharedMemoryAclInvalidated(handleAclInvalidated);
}

ensureAclInvalidationSubscription();

export function setLiveProtectedUserIdentityOverlay(overlay: ProtectedUserIdentityOverlay | null): void {
  ensureAclInvalidationSubscription();
  liveProtectedOverlayGeneration += 1;
  shareKeyHashCache.clear();
  if (!overlay || !overlay.content.trim() || (!overlay.authorizedSessionNames && !overlay.filter)) {
    liveProtectedUserIdentityOverlay = null;
    return;
  }
  liveProtectedUserIdentityOverlay = {
    ...overlay,
    content: overlay.content.trim(),
    aclEpoch: overlay.aclEpoch ?? getSharedMemoryAclEpoch(),
    aclInvalidationSeq,
    crossProcessToken: getCrossProcessAclEpochToken(),
  };
}

export function getLiveProtectedUserIdentityOverlay(): ActiveProtectedOverlay | null {
  ensureAclInvalidationSubscription();
  if (!liveProtectedUserIdentityOverlay) return null;
  if (
    liveProtectedUserIdentityOverlay.aclEpoch !== getSharedMemoryAclEpoch()
    || liveProtectedUserIdentityOverlay.aclInvalidationSeq !== aclInvalidationSeq
    || liveProtectedUserIdentityOverlay.crossProcessToken !== getCrossProcessAclEpochToken()
  ) {
    liveProtectedUserIdentityOverlay = null;
    shareKeyHashCache.clear();
    return null;
  }
  return liveProtectedUserIdentityOverlay;
}

export function captureIdentityAuthorizationSnapshot(): IdentityAuthorizationSnapshot {
  ensureAclInvalidationSubscription();
  return {
    aclEpoch: getSharedMemoryAclEpoch(),
    aclInvalidationSeq,
    overlayGeneration: liveProtectedOverlayGeneration,
    crossProcessToken: getCrossProcessAclEpochToken(),
  };
}

export function isIdentityAuthorizationSnapshotCurrent(snapshot: IdentityAuthorizationSnapshot): boolean {
  return (
    getSharedMemoryAclEpoch() === snapshot.aclEpoch
    && aclInvalidationSeq === snapshot.aclInvalidationSeq
    && liveProtectedOverlayGeneration === snapshot.overlayGeneration
    && getCrossProcessAclEpochToken() === snapshot.crossProcessToken
  );
}

export function enforceCurrentAuthorizationOnPrompt(
  prompt: string | undefined,
  snapshot: IdentityAuthorizationSnapshot,
): string | undefined {
  if (!prompt) return undefined;
  if (isIdentityAuthorizationSnapshotCurrent(snapshot)) return prompt;
  const clean = stripProtectedCloudDocsFromUserIdentity(prompt).stripped.trim();
  return clean.length > 0 ? clean : undefined;
}

/**
 * The ONE place a session's effective identity prompt is derived.
 *
 * The prompt is not session state and is never stored with the session: it is the deterministic rendering of the
 * user / project / session identity profiles (the daemon-local identity store), computed when a session launches, is
 * restored or has its identity refreshed. Storing a copy only made the session database grow by 250-550 KB per
 * session, go stale the moment an identity was edited, and spread the text over rows, snapshots and exports.
 *
 * Importing this module must stay cheap and cycle-free (session-manager.ts imports it): the server-link credentials
 * are loaded lazily.
 */

/** What identifies a session's profiles: its name (SESSION scope), its project (PROJECT scope), the server it is bound to. */
export interface IdentitySessionRef {
  name: string;
  projectName?: string;
  contextNamespace?: { projectId?: unknown } | null;
  pairTaskId?: string;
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

export interface IdentityPersistDeps {
  putProfile?: typeof putLocalSessionIdentityProfile;
  boundServerId?: () => Promise<string | undefined>;
}

export interface IdentityResolverDeps {
  listProfiles?: () => Promise<readonly SessionIdentityProfile[]>;
  listMetadata?: () => Promise<readonly SessionIdentityProfileMeta[]>;
  getProfilesByKeys?: (keys: readonly SessionIdentityProfileKey[]) => Promise<readonly SessionIdentityProfile[]>;
  /** This daemon's bound serverId (the SESSION-scope key is `<serverId>:<sessionName>`). */
  boundServerId?: () => Promise<string | undefined>;
  pairTaskIdForSession?: (sessionName: string) => string | undefined;
  /** Optional live CloudDoc authorization lookup for session-scoped USER identity filtering. */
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
  aclInvalidationSeq = 0;
  lastKnownEffectiveAclEpoch = 0;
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

const INDENTED_CONTINUATION_RE = /^[ \t]+\S/;
const MARKDOWN_HEADING_RE = /^#{1,6}\s+\S/;
const ORG_BOUNDARY_RE = /^<\/(?:enterprise_identity|department_identity|user)\b|^<!--\s*imcodes-org-identity:end\s*-->/i;

export function filterProtectedOverlayByAuthorizedDocs(
  overlayContent: string,
  authorizedDocIds: ReadonlySet<string>,
): string {
  const normalized = overlayContent.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';

  const parts = splitCloudDocXmlBlocks(normalized);
  const hasStructuredDocRef = parts.some(
    (part) => part.kind === 'xml' || extractCloudDocIdsFromText(part.text).length > 0,
  );
  if (!hasStructuredDocRef) {
    return authorizedDocIds.size > 0 ? normalized : '';
  }

  const outChunks: string[] = [];
  for (const part of parts) {
    if (part.kind === 'xml') {
      if (part.docId && authorizedDocIds.has(part.docId)) {
        outChunks.push(part.block.trim());
      }
      continue;
    }

    const lines = part.text.split('\n');
    const keptLines: string[] = [];
    let pendingSectionHeader: string[] = [];
    let inProtectedSection = false;
    let sectionHasKeptDoc = false;
    let skipIndentedContinuation = false;

    const flushPendingHeaderIfNeeded = () => {
      if (pendingSectionHeader.length > 0) {
        keptLines.push(...pendingSectionHeader);
        pendingSectionHeader = [];
      }
    };

    const endSection = () => {
      inProtectedSection = false;
      sectionHasKeptDoc = false;
      pendingSectionHeader = [];
      skipIndentedContinuation = false;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (PROTECTED_CLOUD_DOC_SECTION_HEADING_RE.test(trimmed)) {
        endSection();
        inProtectedSection = true;
        pendingSectionHeader.push(line);
        continue;
      }

      if (inProtectedSection && (ORG_BOUNDARY_RE.test(trimmed) || MARKDOWN_HEADING_RE.test(trimmed))) {
        endSection();
        keptLines.push(line);
        continue;
      }

      const lineDocIds = extractCloudDocIdsFromText(line);
      if (lineDocIds.length > 0) {
        if (lineDocIds.every((id) => authorizedDocIds.has(id))) {
          if (inProtectedSection) {
            flushPendingHeaderIfNeeded();
            sectionHasKeptDoc = true;
          }
          keptLines.push(line);
          skipIndentedContinuation = false;
        } else {
          skipIndentedContinuation = true;
        }
        continue;
      }

      if (
        skipIndentedContinuation
        && INDENTED_CONTINUATION_RE.test(line)
        && !ORG_BOUNDARY_RE.test(trimmed)
        && !MARKDOWN_HEADING_RE.test(trimmed)
      ) {
        continue;
      }
      skipIndentedContinuation = false;

      if (inProtectedSection && !sectionHasKeptDoc) {
        pendingSectionHeader.push(line);
        continue;
      }
      keptLines.push(line);
    }

    const textOut = keptLines.join('\n').trim();
    if (textOut) outChunks.push(textOut);
  }

  return outChunks.join('\n\n').trim();
}

type BatchCloudDocLookupCache = Map<string, Promise<{ mode: 'online'; docIds: ReadonlySet<string> | null } | { mode: 'unbound' }>>;

async function defaultFetchAuthorizedCloudDocIds(
  session: IdentitySessionRef,
  batchCache?: BatchCloudDocLookupCache,
): Promise<{ mode: 'online'; docIds: ReadonlySet<string> | null } | { mode: 'unbound' }> {
  try {
    const { loadCloudDocsDaemonCredential } = await import('./cloud-docs-mcp-deps.js');
    const creds = await loadCloudDocsDaemonCredential();
    if (!creds?.serverUrl || !creds.serverId || !creds.token) {
      return { mode: 'unbound' };
    }
    let sharedMachineAuthority: string | undefined;
    try {
      const [{ getSession }, { readProcessSharedMachineAuthority }] = await Promise.all([
        import('../store/session-store.js'),
        import('./shared-machine-authority-context.js'),
      ]);
      const stored = getSession(session.name);
      if (stored?.sessionInstanceId && stored?.runtimeEpoch) {
        const sma = readProcessSharedMachineAuthority(session.name, {
          sessionInstanceId: stored.sessionInstanceId,
          runtimeEpoch: stored.runtimeEpoch,
        });
        if (sma.required && !sma.authority) {
          return { mode: 'online', docIds: null };
        }
        sharedMachineAuthority = sma.authority ?? undefined;
      }
    } catch {
      // Session store unavailable in isolated unit tests; fall back to daemon credentials.
    }

    const batchKey = `${creds.serverUrl}::${creds.serverId}::${creds.token}::${sharedMachineAuthority ?? ''}`;
    const existing = batchCache?.get(batchKey);
    if (existing) return existing;

    const run = (async (): Promise<{ mode: 'online'; docIds: ReadonlySet<string> | null }> => {
      const acl = createSharedMemoryAclSignal();
      const startSeq = aclInvalidationSeq;
      try {
        const { fetchCloudSkillDocsIndex } = await import('./cloud-docs-mcp-client.js');
        const index = await fetchCloudSkillDocsIndex({
          serverUrl: creds.serverUrl,
          serverId: creds.serverId,
          token: creds.token,
          ...(sharedMachineAuthority ? { sharedMachineAuthority } : {}),
          timeoutMs: 4000,
          signal: acl.signal,
        }, { forceRefresh: true }).catch(() => null);
        if (!index || acl.signal.aborted || getSharedMemoryAclEpoch() !== acl.epoch || aclInvalidationSeq !== startSeq) {
          return { mode: 'online', docIds: null };
        }
        return {
          mode: 'online',
          docIds: new Set(index.docs.map((doc) => doc.id).filter(Boolean)),
        };
      } finally {
        acl.cleanup();
      }
    })();

    batchCache?.set(batchKey, run);
    return run;
  } catch {
    return { mode: 'unbound' };
  }
}

async function resolveAuthorizedOverlayForSessionAsync(
  session: IdentitySessionRef,
  deps: Pick<IdentityResolverDeps, 'fetchAuthorizedCloudDocIds'> = {},
  batchCache?: BatchCloudDocLookupCache,
): Promise<string> {
  const snapshot = captureIdentityAuthorizationSnapshot();
  const active = getLiveProtectedUserIdentityOverlay();
  if (!active) return '';
  if (!active.authorizedSessionNames && !active.filter) return '';
  if (active.authorizedSessionNames && !active.authorizedSessionNames.has(session.name)) return '';
  if (active.filter && !active.filter(session)) return '';

  const isStillCurrent = (): boolean => (
    isIdentityAuthorizationSnapshotCurrent(snapshot)
    && getLiveProtectedUserIdentityOverlay() === active
  );

  if (deps.fetchAuthorizedCloudDocIds) {
    const allowedDocs = await deps.fetchAuthorizedCloudDocIds(session).catch(() => null);
    if (!allowedDocs || !isStillCurrent()) return '';
    return filterProtectedOverlayByAuthorizedDocs(active.content, allowedDocs);
  }

  const liveResult = await defaultFetchAuthorizedCloudDocIds(session, batchCache);
  // Fail closed when unbound, missing credentials, offline, ACL-invalidated, or overlay rotated mid-flight.
  if (liveResult.mode !== 'online' || !liveResult.docIds || !isStillCurrent()) {
    return '';
  }
  return filterProtectedOverlayByAuthorizedDocs(active.content, liveResult.docIds);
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
  deps: Pick<IdentityResolverDeps, 'fetchAuthorizedCloudDocIds'> = {},
): Promise<{ prompt: string | undefined; snapshot: IdentityAuthorizationSnapshot }> {
  const snapshot = captureIdentityAuthorizationSnapshot();
  if (!prompt) return { prompt: undefined, snapshot };
  const { stripped } = stripProtectedCloudDocsFromUserIdentity(prompt);
  const liveOverlay = await resolveAuthorizedOverlayForSessionAsync(session, deps);
  const currentSnapshot = captureIdentityAuthorizationSnapshot();
  const safeOverlay = isIdentityAuthorizationSnapshotCurrent(snapshot) ? liveOverlay : '';
  const combined = [stripped, safeOverlay].filter((part) => part.trim().length > 0).join('\n\n').trim();
  return { prompt: combined.length > 0 ? combined : undefined, snapshot: currentSnapshot };
}

export async function filterIdentityPromptForSessionAsync(
  prompt: string | undefined,
  session: IdentitySessionRef,
  deps: Pick<IdentityResolverDeps, 'fetchAuthorizedCloudDocIds'> = {},
): Promise<string | undefined> {
  return (await filterIdentityPromptForSessionWithSnapshotAsync(prompt, session, deps)).prompt;
}

function applyOverlayToProfiles(
  profiles: readonly SessionIdentityProfile[],
  overlayContent: string,
): SessionIdentityProfile[] {
  if (!overlayContent) return [...profiles];
  const existingUser = profiles.find((profile) => profile.scope === SESSION_IDENTITY_SCOPES.USER && profile.scopeKey === '');
  if (existingUser) {
    return profiles.map((profile) => (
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
    ...profiles,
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
): { rendered: Map<string, ResolvedIdentity>; inconsistentShareKeys: Set<string> } {
  const byKey = new Map<string, SessionIdentityProfile>();
  for (const profile of fetched) {
    byKey.set(profileMapKey(profile.scope, profile.scopeKey), profile);
  }
  const rendered = new Map<string, ResolvedIdentity>();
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
      // Never render partial/missing layers or populate cache from a torn snapshot.
      inconsistentShareKeys.add(shareKey);
      continue;
    }
    const overlayContent = groupOverlays?.get(shareKey) ?? '';
    const prompt = renderSessionIdentityProfiles(applyOverlayToProfiles(resolvedProfiles, overlayContent));
    const resolved: ResolvedIdentity = { prompt, hash: identityPromptHash(prompt) };
    rendered.set(shareKey, resolved);
    if (cacheAllowed) {
      setCachedShareHash(shareKey, resolved.hash);
    }
  }
  return { rendered, inconsistentShareKeys };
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
  emptyDrifted: Array<{ name: string; resolved: ResolvedIdentity }>;
} {
  const candidates: Array<{ session: IdentityDriftSessionRef; shareKey: string }> = [];
  const groupsToLoad = new Map<string, SessionIdentityProfileMeta[]>();
  const groupOverlays = new Map<string, string>();
  const emptyDrifted: Array<{ name: string; resolved: ResolvedIdentity }> = [];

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
        emptyDrifted.push({ name: session.name, resolved: { prompt: undefined, hash: undefined } });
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
  emptyDrifted: ReadonlyArray<{ name: string; resolved: ResolvedIdentity }>,
  candidates: ReadonlyArray<{ session: IdentityDriftSessionRef; shareKey: string }>,
  rendered: ReadonlyMap<string, ResolvedIdentity>,
): Map<string, ResolvedIdentity> {
  const out = new Map<string, ResolvedIdentity>();
  for (const { name, resolved } of emptyDrifted) {
    out.set(name, resolved);
  }
  for (const { session, shareKey } of candidates) {
    const resolved = rendered.get(shareKey);
    if (resolved && session.appliedIdentityHash !== resolved.hash) {
      out.set(session.name, resolved);
    }
  }
  return out;
}

async function resolveOverlaysForEntries(
  entries: readonly SessionWithResolvedKeys<IdentitySessionRef>[],
  deps: IdentityResolverDeps,
  retryOnDrift = true,
): Promise<{ overlays: Map<string, string>; snapshot: IdentityAuthorizationSnapshot }> {
  const snapshot = captureIdentityAuthorizationSnapshot();
  const overlays = new Map<string, string>();
  if (!getLiveProtectedUserIdentityOverlay()) {
    return { overlays, snapshot: captureIdentityAuthorizationSnapshot() };
  }
  const batchCache: BatchCloudDocLookupCache = new Map();
  await Promise.all(entries.map(async ({ session }) => {
    const overlay = await resolveAuthorizedOverlayForSessionAsync(session, deps, batchCache);
    if (overlay) overlays.set(session.name, overlay);
  }));
  if (!isIdentityAuthorizationSnapshotCurrent(snapshot)) {
    shareKeyHashCache.clear();
    if (retryOnDrift && getLiveProtectedUserIdentityOverlay()) {
      return resolveOverlaysForEntries(entries, deps, false);
    }
    return {
      overlays: new Map(),
      snapshot: captureIdentityAuthorizationSnapshot(),
    };
  }
  return { overlays, snapshot };
}

/**
 * Resolve the effective identity of many sessions in one pass. Sessions that share the same set of profiles (the
 * 117 sessions of one user contract) share one rendering. Throws when the identity store cannot be read: a caller that
 * would APPLY the result (the periodic sync) must not mistake an unreadable store for "no identity".
 */
export async function resolveEffectiveIdentitiesWithSnapshot(
  sessions: readonly IdentitySessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<{ identities: Map<string, ResolvedIdentity>; snapshot: IdentityAuthorizationSnapshot }> {
  if (deps.listProfiles) {
    const [profiles, { serverId, entries }] = await Promise.all([
      deps.listProfiles(),
      resolveAllSessionKeys(sessions, deps),
    ]);
    const { overlays: overlayBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);
    const activeOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot)
      ? overlayBySession
      : new Map<string, string>();
    const rendered = new Map<string, ResolvedIdentity>();
    const out = new Map<string, ResolvedIdentity>();
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(profiles, session, serverId, pairTaskId);
      const overlayContent = isIdentityAuthorizationSnapshotCurrent(snapshot)
        ? (activeOverlays.get(session.name) ?? '')
        : '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent);
      let resolved = rendered.get(shareKey);
      if (!resolved) {
        const prompt = renderSessionIdentityProfiles(applyOverlayToProfiles(applicable, overlayContent));
        resolved = { prompt, hash: identityPromptHash(prompt) };
        rendered.set(shareKey, resolved);
      }
      out.set(session.name, resolved);
    }
    return {
      identities: out,
      snapshot: isIdentityAuthorizationSnapshotCurrent(snapshot) ? snapshot : captureIdentityAuthorizationSnapshot(),
    };
  }

  // Resolve all async server/pair/overlay checks BEFORE entering the SQLite read snapshot so
  // concurrent add+delete updates during async awaits never split the store read.
  const { serverId, entries } = await resolveAllSessionKeys(sessions, deps);
  const { overlays: overlayBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);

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
      const useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
      let { groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, useOverlays);
      const keys = collectGroupKeys(groups);
      const fetched = keys.length > 0 ? reader.getProfilesByKeys(keys) : [];
      if (useOverlays && !isIdentityAuthorizationSnapshotCurrent(snapshot)) {
        // ACL invalidated during read: rebuild without protected overlays before returning.
        shareKeyHashCache.clear();
        ({ groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, false));
      }
      const snapshotStillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
      const { rendered, inconsistentShareKeys } = assembleConsistentGroups(
        groups,
        fetched,
        groupOverlays,
        snapshotStillCurrent,
      );
      if (inconsistentShareKeys.size > 0) {
        throw new Error('identity_store_snapshot_inconsistent');
      }
      const out = new Map<string, ResolvedIdentity>();
      for (const { name, shareKey } of sessionShareKeys) {
        const resolved = rendered.get(shareKey);
        if (resolved) out.set(name, resolved);
      }
      return {
        identities: out,
        snapshot: snapshotStillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(),
      };
    });
  }

  const listMetadataFn = deps.listMetadata ?? listLocalSessionIdentityMetadata;
  const getByKeysFn = deps.getProfilesByKeys ?? getLocalSessionIdentityProfilesByKeys;
  for (let attempt = 1; attempt <= MAX_SPLIT_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const metadata = await listMetadataFn();
    const useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
    let { groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, useOverlays);
    const keys = collectGroupKeys(groups);
    const fetched = keys.length > 0 ? await getByKeysFn(keys) : [];
    const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
    if (useOverlays && !stillCurrent) {
      shareKeyHashCache.clear();
      ({ groups, groupOverlays, sessionShareKeys } = buildGroups(metadata, false));
    }
    const { rendered, inconsistentShareKeys } = assembleConsistentGroups(
      groups,
      fetched,
      groupOverlays,
      stillCurrent,
    );
    if (inconsistentShareKeys.size === 0) {
      const out = new Map<string, ResolvedIdentity>();
      for (const { name, shareKey } of sessionShareKeys) {
        const resolved = rendered.get(shareKey);
        if (resolved) out.set(name, resolved);
      }
      return {
        identities: out,
        snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(),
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

/**
 * Metadata-first drift detection for periodic sync:
 * resolves server/pair keys first, then reads lightweight covering-index metadata
 * and any needed PK content inside one synchronous SQLite WAL read snapshot
 * (zero `await` inside), hitting `shareKey -> hash` cache in steady state with
 * zero content reads. Propagates store read errors (fail-closed).
 */
export async function resolveDriftedSessionIdentitiesWithSnapshot(
  sessions: readonly IdentityDriftSessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<{ drifted: Map<string, ResolvedIdentity>; snapshot: IdentityAuthorizationSnapshot }> {
  if (deps.listProfiles) {
    const [profiles, { serverId, entries }] = await Promise.all([
      deps.listProfiles(),
      resolveAllSessionKeys(sessions, deps),
    ]);
    const { overlays: overlayBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);
    const rendered = new Map<string, ResolvedIdentity>();
    const out = new Map<string, ResolvedIdentity>();
    for (const { session, pairTaskId } of entries) {
      const applicable = profilesForSession(profiles, session, serverId, pairTaskId);
      const overlayContent = isIdentityAuthorizationSnapshotCurrent(snapshot)
        ? (overlayBySession.get(session.name) ?? '')
        : '';
      const shareKey = shareKeyForProfiles(applicable, overlayContent);
      let resolved = rendered.get(shareKey);
      if (!resolved) {
        const prompt = renderSessionIdentityProfiles(applyOverlayToProfiles(applicable, overlayContent));
        resolved = { prompt, hash: identityPromptHash(prompt) };
        rendered.set(shareKey, resolved);
      }
      if (session.appliedIdentityHash !== resolved.hash) {
        out.set(session.name, resolved);
      }
    }
    return {
      drifted: out,
      snapshot: isIdentityAuthorizationSnapshotCurrent(snapshot) ? snapshot : captureIdentityAuthorizationSnapshot(),
    };
  }

  const { serverId, entries } = await resolveAllSessionKeys(sessions, deps);
  const { overlays: overlayBySession, snapshot } = await resolveOverlaysForEntries(entries, deps);

  if (!deps.listMetadata && !deps.getProfilesByKeys) {
    return withLocalSessionIdentityReadSnapshot((reader) => {
      const metadata = reader.listMetadata();
      const useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
      let plan = evaluateDriftPlan(
        entries,
        metadata,
        serverId,
        useOverlays ? overlayBySession : new Map<string, string>(),
      );
      if (plan.candidates.length === 0) {
        return {
          drifted: finalizeDriftedMap(plan.emptyDrifted, plan.candidates, new Map()),
          snapshot: useOverlays ? snapshot : captureIdentityAuthorizationSnapshot(),
        };
      }
      const keys = collectGroupKeys(plan.groupsToLoad);
      let fetched = keys.length > 0 ? reader.getProfilesByKeys(keys) : [];
      const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
      if (useOverlays && !stillCurrent) {
        shareKeyHashCache.clear();
        plan = evaluateDriftPlan(entries, metadata, serverId, new Map<string, string>());
        const fallbackKeys = collectGroupKeys(plan.groupsToLoad);
        fetched = fallbackKeys.length > 0 ? reader.getProfilesByKeys(fallbackKeys) : [];
      }
      const { rendered } = assembleConsistentGroups(
        plan.groupsToLoad,
        fetched,
        plan.groupOverlays,
        stillCurrent,
      );
      return {
        drifted: finalizeDriftedMap(plan.emptyDrifted, plan.candidates, rendered),
        snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(),
      };
    });
  }

  const listMetadataFn = deps.listMetadata ?? listLocalSessionIdentityMetadata;
  const getByKeysFn = deps.getProfilesByKeys ?? getLocalSessionIdentityProfilesByKeys;
  for (let attempt = 1; attempt <= MAX_SPLIT_CONSISTENCY_ATTEMPTS; attempt += 1) {
    const metadata = await listMetadataFn();
    const useOverlays = isIdentityAuthorizationSnapshotCurrent(snapshot);
    let plan = evaluateDriftPlan(
      entries,
      metadata,
      serverId,
      useOverlays ? overlayBySession : new Map<string, string>(),
    );
    if (plan.candidates.length === 0) {
      return {
        drifted: finalizeDriftedMap(plan.emptyDrifted, plan.candidates, new Map()),
        snapshot: useOverlays ? snapshot : captureIdentityAuthorizationSnapshot(),
      };
    }
    const keys = collectGroupKeys(plan.groupsToLoad);
    let fetched = keys.length > 0 ? await getByKeysFn(keys) : [];
    const stillCurrent = isIdentityAuthorizationSnapshotCurrent(snapshot);
    if (useOverlays && !stillCurrent) {
      shareKeyHashCache.clear();
      plan = evaluateDriftPlan(entries, metadata, serverId, new Map<string, string>());
      const fallbackKeys = collectGroupKeys(plan.groupsToLoad);
      fetched = fallbackKeys.length > 0 ? await getByKeysFn(fallbackKeys) : [];
    }
    const { rendered, inconsistentShareKeys } = assembleConsistentGroups(
      plan.groupsToLoad,
      fetched,
      plan.groupOverlays,
      stillCurrent,
    );
    if (inconsistentShareKeys.size === 0 || attempt === MAX_SPLIT_CONSISTENCY_ATTEMPTS) {
      // If an injected split reader remains torn across all attempts, inconsistentShareKeys are
      // omitted from `rendered` so affected sessions keep their running `appliedIdentityHash`.
      return {
        drifted: finalizeDriftedMap(plan.emptyDrifted, plan.candidates, rendered),
        snapshot: stillCurrent ? snapshot : captureIdentityAuthorizationSnapshot(),
      };
    }
  }
  return { drifted: new Map(), snapshot: captureIdentityAuthorizationSnapshot() };
}

export async function resolveDriftedSessionIdentities(
  sessions: readonly IdentityDriftSessionRef[],
  deps: IdentityResolverDeps = {},
): Promise<Map<string, ResolvedIdentity>> {
  return (await resolveDriftedSessionIdentitiesWithSnapshot(sessions, deps)).drifted;
}

/**
 * The effective identity prompt of one session, for a launch or restore. Never throws: a launch must not fail because
 * the identity store is unavailable. It then proceeds WITHOUT an identity (not with a stale copy), says so in the log
 * (names only, never content) and counts it; the periodic sync applies the identity as soon as the store is readable.
 */
export async function resolveEffectiveIdentityPromptWithSnapshot(
  session: IdentitySessionRef,
  deps: IdentityResolverDeps = {},
): Promise<{ prompt: string | undefined; snapshot: IdentityAuthorizationSnapshot }> {
  try {
    const { identities, snapshot } = await resolveEffectiveIdentitiesWithSnapshot([session], deps);
    return { prompt: identities.get(session.name)?.prompt, snapshot };
  } catch (error) {
    incrementCounter('identity.resolve_failed');
    logger.warn(
      { session: session.name, reason: error instanceof Error ? error.name : 'unknown' },
      'Session identity could not be resolved; the session proceeds without an identity until the next identity sync',
    );
    return { prompt: undefined, snapshot: captureIdentityAuthorizationSnapshot() };
  }
}

export async function resolveEffectiveIdentityPrompt(
  session: IdentitySessionRef,
  deps: IdentityResolverDeps = {},
): Promise<string | undefined> {
  return (await resolveEffectiveIdentityPromptWithSnapshot(session, deps)).prompt;
}

/**
 * An identity chosen when a session is CREATED (session.start: a selected file or inline text) is stored in the identity
 * store's SESSION scope -- where every later launch, restart, restore and identity sync derives it from -- never in the session
 * record. Without this the first prompt had it (it is handed to the launch) but a restart or the 60 s sync, which derive from
 * the store, would drop it. Best effort by design: a failure is logged (names only) and counted, the session still launches with the
 * identity it was created with, and the sync then applies what the store holds.
 */
export async function persistExplicitSessionIdentity(
  sessionName: string,
  content: string,
  deps: IdentityPersistDeps = {},
): Promise<boolean> {
  try {
    const serverId = (await (deps.boundServerId ?? defaultBoundServerId)()) ?? '';
    await (deps.putProfile ?? putLocalSessionIdentityProfile)({
      scope: SESSION_IDENTITY_SCOPES.SESSION,
      scopeKey: sessionIdentitySessionKey(serverId, sessionName),
      content,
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
