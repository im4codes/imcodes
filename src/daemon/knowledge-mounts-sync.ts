/**
 * Daemon-side Knowledge Mount HTTP client & WS invalidation sync hub.
 *
 * - Fetches deterministic L0 mounted knowledge blocks for session startup /
 *   `/compact` / model_switch / `/clear` boundaries.
 * - Handles `knowledge_mounts.updated` WS pushes by refreshing tracked active
 *   sessions in the background and queuing compact one-shot `<knowledge-delta>`
 *   entries without breaking KV Prefix Cache.
 */

import {
  CLOUD_DOCS_HISTORY_ISOLATED_HEADER,
  CLOUD_DOCS_SESSION_NAME_HEADER,
} from '../../shared/cloud-docs.js';
import {
  KNOWLEDGE_MOUNT_API_PATH,
  KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
  type KnowledgeL0Resolution,
  type KnowledgeMountMode,
  type KnowledgeMountScopeType,
  type KnowledgeMountTargetType,
} from '../../shared/knowledge-mounts.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  extractSessionOrgProjectKeys,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
} from '../../shared/org-units.js';
import { sessionIdentityProjectKey } from '../../shared/session-identity.js';
import { resolveEffectiveSharedSession } from '../../shared/important-memory.js';
import { getAuthenticatedCapabilityOwner } from '../capability/capability-authorization.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { getSharedContextRuntimeCredentials } from '../context/shared-context-runtime.js';
import {
  applyKnowledgeL0UpdateForSession,
  buildKnowledgeDocsPrefixForFreshStart,
  getKnowledgeInvalidationGeneration,
  isKnowledgeInvalidationStale,
  listTrackedKnowledgeSessions,
  markAllKnowledgeSessionsDirty,
  markKnowledgeSessionDirty,
  needsKnowledgeSessionRefresh,
  registerResumedKnowledgeSession,
} from '../context/knowledge-mounts-injection.js';
import { getLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import {
  withSharedMachineAuthorityRetry,
  readSharedMachineAuthorityInvalidationFromResponse,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import logger from '../util/logger.js';

export interface KnowledgeMountsHttpCredentials {
  serverUrl: string;
  serverId: string;
  token: string;
  sharedMachineAuthority?: string | null;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  sessionName?: string;
  actorHistoryIsolated?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncInFlight = false;
let syncQueued = false;

function cleanBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function knowledgeRequest<T>(
  creds: KnowledgeMountsHttpCredentials,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  subpathWithQuery: string,
  body?: unknown,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const base = cleanBaseUrl(creds.serverUrl);
  const sep = subpathWithQuery.includes('?') ? '&' : '?';
  const url = `${base}${KNOWLEDGE_MOUNT_API_PATH}${subpathWithQuery}${sep}serverId=${encodeURIComponent(creds.serverId)}`;
  const fetchFn = creds.fetchImpl ?? fetch;
  const timeoutMs = creds.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  try {
    return await withSharedMachineAuthorityRetry<{ ok: true; data: T } | { ok: false; status: number; error: string }>(
      {
        initialAuthority: creds.sharedMachineAuthority ?? null,
        refreshSharedMachineAuthority: creds.refreshSharedMachineAuthority,
      },
      async (authority) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
          const extra: Record<string, string> = {};
          if (body !== undefined) extra['Content-Type'] = 'application/json';
          if (creds.sessionName?.trim()) extra[CLOUD_DOCS_SESSION_NAME_HEADER] = creds.sessionName.trim();
          if (creds.actorHistoryIsolated === true) extra[CLOUD_DOCS_HISTORY_ISOLATED_HEADER] = '1';
          const headers = daemonServerAuthHeaders(
            {
              serverId: creds.serverId,
              token: creds.token,
              sharedMachineAuthority: authority,
            },
            extra,
          );
          const res = await fetchFn(url, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: controller.signal,
          });
          const invalidated = await readSharedMachineAuthorityInvalidationFromResponse(res);
          const json = await res.json().catch(() => null) as Record<string, unknown> | null;
          if (!res.ok) {
            return {
              result: {
                ok: false as const,
                status: res.status,
                error: typeof json?.error === 'string' ? json.error : `http_${res.status}`,
              },
              authorityInvalidated: invalidated,
            };
          }
          return {
            result: { ok: true as const, data: (json ?? {}) as T },
            authorityInvalidated: invalidated,
          };
        } finally {
          clearTimeout(timer);
        }
      },
    );
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : 'network_error',
    };
  }
}

export async function fetchScopedKnowledgeL0(
  creds: KnowledgeMountsHttpCredentials,
  params: {
    orgUnitIds?: readonly string[];
    projectKey?: string | null;
    sharedSession?: boolean;
    maxTokens?: number;
  },
): Promise<KnowledgeL0Resolution | null> {
  const qs = new URLSearchParams();
  if (params.orgUnitIds && params.orgUnitIds.length > 0) {
    qs.set('orgUnitIds', params.orgUnitIds.join(','));
  }
  if (params.projectKey?.trim()) qs.set('projectKey', params.projectKey.trim());
  if (params.sharedSession) qs.set('sharedSession', '1');
  if (params.maxTokens !== undefined) qs.set('maxTokens', String(Math.max(0, Math.trunc(params.maxTokens))));
  const res = await knowledgeRequest<KnowledgeL0Resolution>(
    creds,
    'GET',
    `/resolve-l0${qs.toString() ? `?${qs.toString()}` : ''}`,
  );
  if (!res.ok || !Array.isArray(res.data?.entries)) return null;
  return res.data;
}

export async function fetchKnowledgeMountOverviewClient(
  creds: KnowledgeMountsHttpCredentials,
  params: {
    scopeType?: KnowledgeMountScopeType;
    scopeId?: string;
    orgUnitIds?: readonly string[];
    projectKey?: string | null;
    sharedSession?: boolean;
  },
) {
  const qs = new URLSearchParams();
  if (params.scopeType) qs.set('scopeType', params.scopeType);
  if (params.scopeId !== undefined) qs.set('scopeId', params.scopeId);
  if (params.orgUnitIds && params.orgUnitIds.length > 0) qs.set('orgUnitIds', params.orgUnitIds.join(','));
  if (params.projectKey?.trim()) qs.set('projectKey', params.projectKey.trim());
  if (params.sharedSession) qs.set('sharedSession', '1');
  return knowledgeRequest<Record<string, unknown>>(creds, 'GET', qs.toString() ? `?${qs.toString()}` : '');
}

export async function upsertKnowledgeMountClient(
  creds: KnowledgeMountsHttpCredentials,
  body: {
    scopeType: KnowledgeMountScopeType;
    scopeId?: string;
    targetType: KnowledgeMountTargetType;
    targetId: string;
    mountMode?: KnowledgeMountMode;
    note?: string;
  },
) {
  return knowledgeRequest<{ mount: Record<string, unknown> }>(creds, 'POST', '', body);
}

export async function deleteKnowledgeMountClient(
  creds: KnowledgeMountsHttpCredentials,
  mountId: string,
) {
  return knowledgeRequest<{ ok: boolean; deleted?: Record<string, unknown> }>(
    creds,
    'DELETE',
    `/${encodeURIComponent(mountId)}`,
  );
}

export async function setKnowledgeScopePrefsClient(
  creds: KnowledgeMountsHttpCredentials,
  body: {
    scopeType: KnowledgeMountScopeType;
    scopeId: string;
    inheritUserMounts: boolean;
  },
) {
  return knowledgeRequest<{ pref: Record<string, unknown> }>(creds, 'PUT', '/prefs', body);
}

export async function fetchKnowledgeFolderOutlineClient(
  creds: KnowledgeMountsHttpCredentials,
  folderId: string,
  params?: {
    orgUnitIds?: readonly string[];
    projectKey?: string | null;
    sharedSession?: boolean;
  },
) {
  const qs = new URLSearchParams();
  if (params?.orgUnitIds && params.orgUnitIds.length > 0) {
    qs.set('orgUnitIds', params.orgUnitIds.join(','));
  }
  if (params?.projectKey?.trim()) qs.set('projectKey', params.projectKey.trim());
  if (params?.sharedSession) qs.set('sharedSession', '1');
  return knowledgeRequest<{
    ok: boolean;
    folderId: string | null;
    folderName: string;
    docCount: number;
    folderCount: number;
    docs: Array<Record<string, unknown>>;
    markdown: string;
    visibility: string;
  }>(creds, 'GET', `/folder-outline/${encodeURIComponent(folderId)}${qs.toString() ? `?${qs.toString()}` : ''}`);
}

export async function searchScopedKnowledgeClient(
  creds: KnowledgeMountsHttpCredentials,
  body: {
    query: string;
    orgUnitIds?: readonly string[];
    projectKey?: string | null;
    sessionName?: string;
    sharedSession?: boolean;
    mode?: 'hybrid' | 'vector' | 'lexical';
    limit?: number;
    maxChunksPerDoc?: number;
  },
) {
  return knowledgeRequest<{
    query: string;
    effectiveMode: string;
    embeddingAvailable: boolean;
    visibility: string;
    totalAccessibleDocs: number;
    mountedDocCount: number;
    inheritUserMounts: boolean;
    hits: Array<{
      docId: string;
      name: string;
      citation: string;
      headingPath: string;
      locationLabel: string;
      excerpt: string;
      score: number;
      vectorScore: number | null;
      lexicalScore: number | null;
      source: string;
      indexStatus: string;
      updatedAt: number;
    }>;
  }>(creds, 'POST', '/search', body);
}

export function resolveSessionKnowledgeScopeContext(params: {
  sessionName: string;
  serverId?: string;
  trustedOwnerId?: string;
  contextNamespace?: { scope?: string; projectId?: string; userId?: string } | null;
  projectName?: string | null;
  parentSession?: string | null;
  participantRestricted?: boolean;
}): {
  cleanSession: string;
  sharedSession: boolean;
  ownerUserId: string | undefined;
  projectKey: string | null;
  orgUnitAncestorIds: string[];
} {
  const cleanSession = params.sessionName.trim();
  const sharedSession = resolveEffectiveSharedSession({
    participantRestricted: params.participantRestricted,
    namespaceScope: params.contextNamespace?.scope,
  });
  const ownerUserId = params.trustedOwnerId?.trim()
    || params.contextNamespace?.userId?.trim()
    || (params.serverId ? getAuthenticatedCapabilityOwner(params.serverId)?.trim() : undefined)
    || undefined;
  const projectKey = sessionIdentityProjectKey({
    contextNamespace: params.contextNamespace ?? undefined,
    project: params.projectName ?? undefined,
  }) || null;
  const extracted = extractSessionOrgProjectKeys({
    projectName: params.projectName ?? undefined,
    contextNamespace: params.contextNamespace ?? undefined,
  });
  let orgUnitAncestorIds: string[] = [];
  try {
    const orgSnap = getLocalOrgUnitsSnapshot();
    if (orgSnap) {
      const boundUnitId = resolveSessionOrgUnitId(orgSnap.bindings, {
        serverId: params.serverId ?? null,
        sessionName: cleanSession,
        parentSession: params.parentSession ?? null,
        projectKey: extracted.projectKey ?? projectKey,
        canonicalProjectKey: extracted.canonicalProjectKey ?? null,
      });
      if (boundUnitId) {
        orgUnitAncestorIds = resolveOrgUnitAncestorChain(orgSnap.units, boundUnitId).map((u) => u.id);
      }
    }
  } catch {
    orgUnitAncestorIds = [];
  }
  return { cleanSession, sharedSession, ownerUserId, projectKey, orgUnitAncestorIds };
}

/**
 * Register a resumed session baseline without re-emitting `<knowledge-docs>`,
 * marking it dirty so the next ordinary turn reconciles against the live server.
 */
export function registerResumedKnowledgeSessionForRuntime(params: {
  sessionName: string;
  serverId?: string;
  trustedOwnerId?: string;
  contextNamespace?: { scope?: string; projectId?: string; userId?: string } | null;
  projectName?: string | null;
  parentSession?: string | null;
  participantRestricted?: boolean;
}): void {
  const ctx = resolveSessionKnowledgeScopeContext(params);
  registerResumedKnowledgeSession({
    sessionId: ctx.cleanSession,
    userId: ctx.ownerUserId,
    sharedSession: ctx.sharedSession,
    orgUnitAncestorIds: ctx.orgUnitAncestorIds,
    projectKey: ctx.projectKey,
    serverId: params.serverId ?? null,
  });
}

export interface ReconcileKnowledgeTurnResult {
  ok: boolean;
  sharedSession: boolean;
  userId: string | null;
  audienceDigest: string | null | undefined;
  orgUnitAncestorIds: string[];
  projectKey: string | null;
}

/**
 * Refresh L0 state for a tracked session on an ordinary turn when dirty,
 * shared (always verifies live collaborator audience), post-initial-failure,
 * or after a scope/audience change.
 */
export async function reconcileKnowledgeSessionForTurn(params: {
  sessionName: string;
  serverId?: string;
  trustedOwnerId?: string;
  contextNamespace?: { scope?: string; projectId?: string; userId?: string } | null;
  projectName?: string | null;
  parentSession?: string | null;
  participantRestricted?: boolean;
  sharedMachineAuthority?: string | null;
  force?: boolean;
  timeoutMs?: number;
  allowDiskCredentialsFallback?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<ReconcileKnowledgeTurnResult> {
  const ctx = resolveSessionKnowledgeScopeContext(params);
  const baseResult: ReconcileKnowledgeTurnResult = {
    ok: false,
    sharedSession: ctx.sharedSession,
    userId: ctx.ownerUserId ?? null,
    audienceDigest: undefined,
    orgUnitAncestorIds: ctx.orgUnitAncestorIds,
    projectKey: ctx.projectKey,
  };
  const mustReconcile = params.force
    || ctx.sharedSession
    || needsKnowledgeSessionRefresh(ctx.cleanSession, {
      userId: ctx.ownerUserId,
      sharedSession: ctx.sharedSession,
      orgUnitAncestorIds: ctx.orgUnitAncestorIds,
      projectKey: ctx.projectKey,
    });
  if (!mustReconcile) {
    return { ...baseResult, ok: true };
  }
  const runtimeCreds = getSharedContextRuntimeCredentials();
  const creds = runtimeCreds?.workerUrl && runtimeCreds.serverId && runtimeCreds.token
    ? runtimeCreds
    : (params.allowDiskCredentialsFallback === false ? null : await loadCredentials().catch(() => null));
  if (!creds?.workerUrl || !creds.serverId || !creds.token) {
    markKnowledgeSessionDirty(ctx.cleanSession);
    return baseResult;
  }
  const startGen = getKnowledgeInvalidationGeneration(ctx.cleanSession);
  const resolution = await fetchScopedKnowledgeL0(
    {
      serverUrl: creds.workerUrl,
      serverId: creds.serverId,
      token: creds.token,
      ...(params.sharedMachineAuthority ? { sharedMachineAuthority: params.sharedMachineAuthority } : {}),
      sessionName: ctx.cleanSession,
      timeoutMs: params.timeoutMs ?? 2_500,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    },
    {
      orgUnitIds: ctx.orgUnitAncestorIds,
      projectKey: ctx.projectKey,
      sharedSession: ctx.sharedSession,
    },
  );
  if (!resolution) {
    markKnowledgeSessionDirty(ctx.cleanSession);
    return baseResult;
  }
  if (isKnowledgeInvalidationStale(ctx.cleanSession, startGen)) {
    markKnowledgeSessionDirty(ctx.cleanSession);
    return baseResult;
  }
  applyKnowledgeL0UpdateForSession(ctx.cleanSession, resolution, {
    ownerUserId: ctx.ownerUserId,
    sharedSession: ctx.sharedSession,
    orgUnitAncestorIds: ctx.orgUnitAncestorIds,
    projectKey: ctx.projectKey,
    expectedRevision: startGen.revision,
  });
  const ok = resolution.fingerprint !== 'fail_closed' && resolution.audienceDigest !== 'fail_closed';
  return {
    ...baseResult,
    ok,
    audienceDigest: resolution.audienceDigest ?? null,
  };
}

/**
 * Fetch scoped L0 knowledge docs for a fresh session boundary and build the
 * bounded `<knowledge-docs>` block. Even when `maxTokens <= 0`, fetches and
 * registers the delta baseline so later mount updates still emit `<knowledge-delta>`.
 * Never throws; returns `{ ok: false }` on offline/error so callers retry.
 */
export async function resolveKnowledgeDocsPrefixForSession(params: {
  sessionName: string;
  serverId?: string;
  trustedOwnerId?: string;
  contextNamespace?: { scope?: string; projectId?: string; userId?: string } | null;
  projectName?: string | null;
  parentSession?: string | null;
  participantRestricted?: boolean;
  sharedMachineAuthority?: string | null;
  maxTokens?: number;
  timeoutMs?: number;
  allowDiskCredentialsFallback?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ prefixText: string; usedTokens: number; ok: boolean; audienceDigest: string | null | undefined }> {
  const maxTokens = Math.max(0, Math.trunc(params.maxTokens ?? KNOWLEDGE_MOUNT_L0_MAX_TOKENS));
  const runtimeCreds = getSharedContextRuntimeCredentials();
  const creds = runtimeCreds?.workerUrl && runtimeCreds.serverId && runtimeCreds.token
    ? runtimeCreds
    : (params.allowDiskCredentialsFallback === false ? null : await loadCredentials().catch(() => null));
  if (!creds?.workerUrl || !creds.serverId || !creds.token) {
    return { prefixText: '', usedTokens: 0, ok: false, audienceDigest: undefined };
  }
  const ctx = resolveSessionKnowledgeScopeContext(params);
  const startGen = getKnowledgeInvalidationGeneration(ctx.cleanSession);
  const resolution = await fetchScopedKnowledgeL0(
    {
      serverUrl: creds.workerUrl,
      serverId: creds.serverId,
      token: creds.token,
      ...(params.sharedMachineAuthority ? { sharedMachineAuthority: params.sharedMachineAuthority } : {}),
      sessionName: ctx.cleanSession,
      timeoutMs: params.timeoutMs ?? 4_000,
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    },
    {
      orgUnitIds: ctx.orgUnitAncestorIds,
      projectKey: ctx.projectKey,
      sharedSession: ctx.sharedSession,
      maxTokens,
    },
  );
  if (!resolution) {
    return { prefixText: '', usedTokens: 0, ok: false, audienceDigest: undefined };
  }
  // If an invalidation event arrived while this fresh/retry fetch was in flight
  // (even before any session entry existed), refuse to commit the stale snapshot
  // so the runtime keeps `_knowledgeDocsNeedsRefresh = true` and retries next turn.
  if (isKnowledgeInvalidationStale(ctx.cleanSession, startGen)) {
    markKnowledgeSessionDirty(ctx.cleanSession);
    return { prefixText: '', usedTokens: 0, ok: false, audienceDigest: undefined };
  }
  const built = buildKnowledgeDocsPrefixForFreshStart({
    sessionId: ctx.cleanSession,
    resolution,
    userId: ctx.ownerUserId,
    sharedSession: ctx.sharedSession,
    orgUnitAncestorIds: ctx.orgUnitAncestorIds,
    projectKey: ctx.projectKey,
    serverId: creds.serverId,
    maxTokens,
  });
  return {
    prefixText: built.prefixText,
    usedTokens: built.usedTokens,
    ok: resolution.fingerprint !== 'fail_closed' && resolution.audienceDigest !== 'fail_closed',
    audienceDigest: resolution.audienceDigest ?? null,
  };
}

async function runKnowledgeSync(): Promise<void> {
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  try {
    const creds = await loadCredentials().catch(() => null);
    if (!creds?.serverId || !creds.workerUrl || !creds.token) {
      markAllKnowledgeSessionsDirty();
      return;
    }
    const ownerUserId = getAuthenticatedCapabilityOwner(creds.serverId)?.trim();
    if (!ownerUserId) {
      markAllKnowledgeSessionsDirty();
      return;
    }
    const tracked = listTrackedKnowledgeSessions(ownerUserId);
    for (const session of tracked) {
      // Shared/participant sessions stay dirty and refresh on next turn with live authority.
      if (session.sharedSession) continue;
      const startGen = getKnowledgeInvalidationGeneration(session.sessionId);
      const resolution = await fetchScopedKnowledgeL0(
        {
          serverUrl: creds.workerUrl,
          serverId: creds.serverId,
          token: creds.token,
          sessionName: session.sessionId,
          timeoutMs: 5_000,
        },
        {
          orgUnitIds: session.orgUnitAncestorIds,
          projectKey: session.projectKey,
          sharedSession: false,
        },
      );
      if (resolution && !isKnowledgeInvalidationStale(session.sessionId, startGen)) {
        applyKnowledgeL0UpdateForSession(session.sessionId, resolution, {
          ownerUserId,
          sharedSession: false,
          orgUnitAncestorIds: session.orgUnitAncestorIds,
          projectKey: session.projectKey,
          expectedRevision: startGen.revision,
        });
      }
    }
  } catch (err) {
    logger.debug({ err }, 'knowledge_mounts background sync skipped');
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      scheduleKnowledgeMountsBackgroundSync(150);
    }
  }
}

export function scheduleKnowledgeMountsBackgroundSync(delayMs = 250): void {
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void runKnowledgeSync();
  }, Math.max(0, delayMs));
  syncTimer.unref?.();
}

export function handleKnowledgeMountsInvalidated(_cmd: Record<string, unknown>): void {
  // Immediately mark all tracked sessions dirty (and record mutation event for cold-resume
  // detection) synchronously; only debounce/coalesce the network refresh itself.
  markAllKnowledgeSessionsDirty(undefined, { fromMutationEvent: true });
  scheduleKnowledgeMountsBackgroundSync(200);
}
