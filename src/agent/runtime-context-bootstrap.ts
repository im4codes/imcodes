import type {
  ContextFreshness,
  ContextNamespace,
  MemoryRecallSourceKind,
  SharedScopePolicyOverride,
  TransportMemoryRecallArtifact,
  TransportMemoryRecallItem,
} from '../../shared/context-types.js';
import { GitOriginRepositoryIdentityService } from './repository-identity-service.js';
import { detectRepo } from '../repo/detector.js';
import { getRepoGenerationSnapshot } from '../repo/generation.js';
import { fetchBackendStartupMemoryItems } from '../context/backend-startup-memory.js';
import { fetchBackendSharedContextNamespace } from '../context/backend-context-namespace.js';
import { getSharedContextRuntimeCredentials } from '../context/shared-context-runtime.js';
import type { MemorySearchResultItem } from '../context/memory-search.js';
import {
  STARTUP_MEMORY_TOTAL_LIMIT,
  selectStartupMemoryByPolicy,
  selectStartupObservationItems,
  type StartupMemoryCandidate,
} from '../context/startup-memory.js';
import { collectSkillStartupCandidates } from '../context/skill-startup-context.js';
import { getAuthenticatedCapabilityOwner } from '../capability/capability-authorization.js';
import { selectStartupMemoryForBootstrap } from '../context/memory-recall-client.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import {
  buildStartupCloudSkillDocsText,
  buildStartupProjectMemoryText,
  formatRelatedPastWorkSummary,
  renderStartupManagedSkillsText,
} from '../../shared/memory-recall-format.js';
import type { CloudSkillDocIndexResponse, CloudSkillDocsBinding } from '../../shared/cloud-docs.js';
import { buildExternalMcpExtensionsHintText } from '../../shared/external-mcp-hint.js';
import type {
  ExternalMcpExtensionsHintBinding,
  ExternalMcpExtensionsHintCatalog,
} from '../../shared/external-mcp-hint.js';
import {
  computeCloudSkillDocsAuthorityDigest,
  fetchCloudSkillDocsIndex,
  readCloudSkillDocsCacheEpoch,
} from '../daemon/cloud-docs-mcp-client.js';
import {
  fetchTurnScopedExternalMcpHint,
} from '../daemon/external-mcp-catalog-hint.js';
import { resolveSessionKnowledgeScopeContext } from '../daemon/knowledge-mounts-sync.js';
import { readProcessSharedMachineAuthority } from '../daemon/shared-machine-authority-context.js';
import { getSession } from '../store/session-store.js';
import { isMemoryScope } from '../../shared/memory-scope.js';
import { registerMemoryShortRef } from '../context/memory-short-ref.js';
import { attachMemoryShortRefs } from '../context/memory-recall-refs.js';
import { projectionOwnerCache } from '../daemon/memory-projection-owner-cache.js';
import { matchesContextConsumerNamespace } from '../../shared/actionable-consumer-scope.js';
import { isMemoryInjectionEnabled } from '../context/memory-injection-toggle.js';
import { isMemoryDaemonEnabled } from '../store/memory-daemon-switch.js';
import {
  createSharedMemoryAclSignal,
  getSharedMemoryAclEpoch,
  isEnterpriseSharedScope,
} from '../daemon/shared-context-acl-state.js';

export interface TransportContextBootstrapInput {
  projectDir?: string;
  /** Exact IM.codes session identity for session-scoped managed Skill bindings. */
  sessionId?: string;
  /** Exact provider and bound daemon identities for managed Skill bindings. */
  providerId?: string;
  serverId?: string;
  /** Account owner learned from the current authenticated ServerLink. */
  trustedOwnerId?: string;
  transportConfig?: Record<string, unknown> | null;
  /** When true, skip the expensive startup-memory build step entirely. */
  startupMemoryAlreadyInjected?: boolean;
  /** Independent of `startupMemoryAlreadyInjected`: skip Cloud Skill Docs fetch/injection
   *  once already delivered for this provider conversation. */
  cloudSkillDocsAlreadyDelivered?: boolean;
  /** True only when the target provider isolates per-actor turn history across turns. */
  actorHistoryIsolated?: boolean;
  /**
   * Called as soon as the namespace is known — before any context-store call (freshness,
   * memory-injection toggle, startup memory). A launch that has to give up on the full
   * bootstrap at its budget still keeps this much.
   */
  onNamespaceResolved?: (stage: TransportContextNamespaceStage) => void;
}

export interface TransportContextBootstrap {
  namespace: ContextNamespace;
  diagnostics: string[];
  remoteProcessedFreshness?: ContextFreshness;
  localProcessedFreshness?: ContextFreshness;
  retryExhausted?: boolean;
  sharedPolicyOverride?: SharedScopePolicyOverride;
  startupMemory?: TransportMemoryRecallArtifact;
}

/** The part of the bootstrap that needs no context-store access (namespace + its control-plane facts). */
export type TransportContextNamespaceStage = Omit<TransportContextBootstrap, 'localProcessedFreshness' | 'startupMemory'>;

/**
 * Cap on each control-plane fetch the bootstrap makes (namespace resolution, remote startup
 * memory). Deliberately below the default transport context budget (2.5 s) so a hung backend
 * costs one step, not the whole budget; the budget still bounds the total.
 */
export const BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS = 2_000;

const repositoryIdentityService = new GitOriginRepositoryIdentityService();

/**
 * The bootstrap runs on every send and live-context ingest but only needs the
 * origin URL, which barely changes. Re-running detectRepo's git/ssh/CLI/auth chain
 * each time is what made this the second-largest spawner on the daemon main thread,
 * so the URL is cached per project directory. A repo generation bump (an explicit
 * repo refresh) invalidates the entry; otherwise it expires so an outside
 * `git remote set-url` is still picked up. Failures are cached too (a directory
 * that is not a repo stays not-a-repo for the TTL).
 */
export const ORIGIN_URL_CACHE_TTL_MS = 60_000;
const originUrlCache = new Map<string, { url: string | null; repoGeneration: number; expiresAt: number }>();
const originUrlInflight = new Map<string, Promise<string | null>>();

export function __clearOriginUrlCacheForTests(): void {
  originUrlCache.clear();
  originUrlInflight.clear();
}

export async function resolveCachedOriginUrl(projectDir: string): Promise<string | null> {
  const { repoGeneration } = getRepoGenerationSnapshot(projectDir);
  const cached = originUrlCache.get(projectDir);
  if (cached && cached.expiresAt > Date.now() && cached.repoGeneration === repoGeneration) return cached.url;
  const inflight = originUrlInflight.get(projectDir);
  if (inflight) return inflight;
  const lookup = (async (): Promise<string | null> => {
    let url: string | null = null;
    try {
      url = (await detectRepo(projectDir)).info?.remoteUrl ?? null;
    } catch {
      url = null;
    }
    originUrlCache.set(projectDir, { url, repoGeneration, expiresAt: Date.now() + ORIGIN_URL_CACHE_TTL_MS });
    return url;
  })().finally(() => {
    originUrlInflight.delete(projectDir);
  });
  originUrlInflight.set(projectDir, lookup);
  return lookup;
}

export async function resolveTransportContextBootstrap(
  input: TransportContextBootstrapInput,
): Promise<TransportContextBootstrap> {
  const projectDir = input.projectDir?.trim();
  const cloudDocsDelivered = input.cloudSkillDocsAlreadyDelivered === true;
  const actorHistoryIsolated = input.actorHistoryIsolated === true;
  const explicitNamespace = parseExplicitContextNamespace(input.transportConfig);
  if (explicitNamespace) {
    return await buildBootstrapResult(explicitNamespace, {
      diagnostics: ['namespace:explicit'],
    }, input.startupMemoryAlreadyInjected, projectDir, input.sessionId, input.providerId, input.serverId, input.trustedOwnerId, input.onNamespaceResolved, cloudDocsDelivered, actorHistoryIsolated);
  }

  let originUrl: string | null | undefined;
  if (projectDir) {
    try {
      originUrl = await resolveCachedOriginUrl(projectDir);
    } catch {
      originUrl = null;
    }
  }
  const canonical = await repositoryIdentityService.resolveAsync({
    cwd: projectDir,
    originUrl,
  });
  if (canonical.kind === 'git-origin') {
    const credentials = getSharedContextRuntimeCredentials();
    if (credentials) {
      try {
        const resolved = await fetchBackendSharedContextNamespace(credentials, canonical.key, { timeoutMs: BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS });
        if (resolved?.namespace) {
          const namespace = resolved.namespace;
          return await buildBootstrapResult(namespace, {
            diagnostics: ['namespace:server-control-plane', ...resolved.diagnostics],
            remoteProcessedFreshness: resolved.remoteProcessedFreshness,
            retryExhausted: resolved.retryExhausted,
            sharedPolicyOverride: resolved.sharedPolicyOverride,
          }, input.startupMemoryAlreadyInjected, projectDir, input.sessionId, input.providerId, input.serverId, input.trustedOwnerId, input.onNamespaceResolved, cloudDocsDelivered, actorHistoryIsolated);
        }
        const personalNamespace: ContextNamespace = {
          scope: 'personal',
          projectId: canonical.key,
        };
        return await buildBootstrapResult(personalNamespace, {
          diagnostics: ['namespace:server-personal-fallback', ...(resolved?.diagnostics ?? [])],
          remoteProcessedFreshness: resolved?.remoteProcessedFreshness,
          retryExhausted: resolved?.retryExhausted,
        }, input.startupMemoryAlreadyInjected, projectDir, input.sessionId, input.providerId, input.serverId, input.trustedOwnerId, input.onNamespaceResolved, cloudDocsDelivered, actorHistoryIsolated);
      } catch {
        const personalNamespace: ContextNamespace = {
          scope: 'personal',
          projectId: canonical.key,
        };
        return await buildBootstrapResult(personalNamespace, {
          diagnostics: ['namespace:server-resolution-failed', 'namespace:git-origin'],
        }, input.startupMemoryAlreadyInjected, projectDir, input.sessionId, input.providerId, input.serverId, input.trustedOwnerId, input.onNamespaceResolved, cloudDocsDelivered, actorHistoryIsolated);
      }
    }
  }

  const fallbackNamespace: ContextNamespace = {
    scope: 'personal',
    projectId: canonical.key,
  };
  return await buildBootstrapResult(fallbackNamespace, {
    diagnostics: [`namespace:${canonical.kind}`],
  }, input.startupMemoryAlreadyInjected, projectDir, input.sessionId, input.providerId, input.serverId, input.trustedOwnerId, input.onNamespaceResolved, cloudDocsDelivered, actorHistoryIsolated);
}

async function buildBootstrapResult(
  namespace: ContextNamespace,
  extras: Omit<TransportContextBootstrap, 'namespace' | 'localProcessedFreshness' | 'startupMemory'>,
  skipStartupMemory = false,
  projectDir?: string,
  sessionId?: string,
  providerId?: string,
  serverId?: string,
  trustedOwnerId?: string,
  onNamespaceResolved?: (stage: TransportContextNamespaceStage) => void,
  cloudSkillDocsAlreadyDelivered = false,
  actorHistoryIsolated = false,
): Promise<TransportContextBootstrap> {
  try {
    onNamespaceResolved?.({ namespace, ...extras, diagnostics: [...(extras.diagnostics ?? [])] });
  } catch {
    // an observer must never break the bootstrap
  }
  // Provider conversations retain ordinary startup memory across cold restore,
  // but managed Skill authority/generation can change while they are offline.
  // Rebuild only the bounded managed catalog/policy in that case. The same
  // managedSkillsOnly path also serves a namespace that has auto-injection of
  // recent history/related memory turned off via `memory_injection_set` —
  // managed Skills are a different, still-wanted concept and stay injected.
  const daemonMemoryEnabled = isMemoryDaemonEnabled();
  const memoryInjectionEnabled = daemonMemoryEnabled
    ? await isMemoryInjectionEnabled(namespace).catch(() => true)
    : false;
  const includeCloudSkillDocs = !cloudSkillDocsAlreadyDelivered;
  const startupMemory = (skipStartupMemory || !memoryInjectionEnabled)
    ? await buildTransportStartupMemory(namespace, {
        projectDir, sessionId, providerId, serverId, trustedOwnerId,
        managedSkillsOnly: true,
        includeCloudSkillDocs,
        actorHistoryIsolated,
      })
    : await buildTransportStartupMemoryForBootstrap(namespace, projectDir, sessionId, providerId, serverId, trustedOwnerId, includeCloudSkillDocs, actorHistoryIsolated);
  let localProcessedFreshness: ContextFreshness | undefined;
  const diagnostics = [...(extras.diagnostics ?? [])];
  if (daemonMemoryEnabled) {
    try {
      localProcessedFreshness = await getContextStoreClient().run<ContextFreshness>(
        'getLocalProcessedFreshness', [namespace],
      );
    } catch {
      diagnostics.push('local-processed-freshness:unavailable');
    }
  } else {
    diagnostics.push('daemon-memory:disabled');
  }
  return {
    namespace,
    ...extras,
    diagnostics,
    ...(localProcessedFreshness ? { localProcessedFreshness } : {}),
    startupMemory,
  };
}

export interface CanonicalCloudTurnAuthority {
  state: 'owner' | 'participant' | 'mixed' | 'none';
  authority: string | null;
}

export function buildCloudSkillDocsBinding(params: {
  sharedMachineAuthority?: string | null;
  token?: string | null;
  epoch?: string;
}): CloudSkillDocsBinding | undefined {
  const sma = params.sharedMachineAuthority?.trim();
  if (sma) {
    return {
      actorKind: 'participant',
      authorityDigest: computeCloudSkillDocsAuthorityDigest(sma),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
    };
  }
  const token = params.token?.trim();
  if (!token) return undefined;
  return {
    actorKind: 'owner',
    authorityDigest: computeCloudSkillDocsAuthorityDigest(token),
    ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
  };
}

export function buildExpectedCloudSkillDocsBinding(
  turnOrigin: CanonicalCloudTurnAuthority,
): CloudSkillDocsBinding | null | undefined {
  if (turnOrigin.state === 'mixed') return null;
  if (turnOrigin.state === 'participant') {
    const sma = turnOrigin.authority?.trim();
    if (!sma) return null;
    return {
      actorKind: 'participant',
      authorityDigest: computeCloudSkillDocsAuthorityDigest(sma),
    };
  }
  const credentials = getSharedContextRuntimeCredentials();
  if (!credentials?.token?.trim()) return undefined;
  return {
    actorKind: 'owner',
    authorityDigest: computeCloudSkillDocsAuthorityDigest(credentials.token),
  };
}

export async function fetchTurnScopedCloudSkillDocs(options: {
  sessionId?: string;
  turnOrigin?: CanonicalCloudTurnAuthority;
  actorHistoryIsolated?: boolean;
  contextNamespace?: ContextNamespace;
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<{ index: CloudSkillDocIndexResponse | null; binding?: CloudSkillDocsBinding }> {
  const credentials = getSharedContextRuntimeCredentials();
  if (!credentials?.workerUrl || !credentials.serverId || !credentials.token) {
    return { index: null };
  }

  let sharedMachineAuthority: string | undefined;
  if (options.turnOrigin) {
    if (options.turnOrigin.state === 'mixed') return { index: null };
    if (options.turnOrigin.state === 'participant') {
      const canonical = options.turnOrigin.authority?.trim();
      if (!canonical) return { index: null };
      sharedMachineAuthority = canonical;
    }
  } else if (options.sessionId) {
    try {
      const session = getSession(options.sessionId);
      if (session?.sessionInstanceId && session?.runtimeEpoch) {
        const sma = readProcessSharedMachineAuthority(options.sessionId, {
          sessionInstanceId: session.sessionInstanceId,
          runtimeEpoch: session.runtimeEpoch,
        });
        if (sma.required && !sma.authority) return { index: null };
        if (sma.authority) sharedMachineAuthority = sma.authority;
      }
    } catch {
      // Session store unavailable in isolated unit tests; continue with daemon credential.
    }
  }

  let scopeOrgUnitIds: string[] = [];
  let scopeProjectKey: string | null = null;
  if (options.sessionId) {
    try {
      const session = getSession(options.sessionId);
      const ctx = resolveSessionKnowledgeScopeContext({
        sessionName: options.sessionId,
        serverId: credentials.serverId,
        contextNamespace: options.contextNamespace ?? session?.contextNamespace ?? null,
        projectName: session?.projectName ?? null,
        parentSession: session?.parentSession ?? null,
        participantRestricted: Boolean(sharedMachineAuthority),
      });
      scopeOrgUnitIds = ctx.orgUnitAncestorIds;
      scopeProjectKey = ctx.projectKey;
    } catch {
      // Optional scope lookup; continue safely in isolated unit tests.
    }
  }

  const epoch = readCloudSkillDocsCacheEpoch(credentials.serverId);
  const index = await fetchCloudSkillDocsIndex({
    serverUrl: credentials.workerUrl,
    serverId: credentials.serverId,
    token: credentials.token,
    ...(sharedMachineAuthority ? { sharedMachineAuthority } : {}),
    ...(options.sessionId ? { sessionName: options.sessionId } : {}),
    ...(options.actorHistoryIsolated !== undefined ? { actorHistoryIsolated: options.actorHistoryIsolated } : {}),
    ...(scopeOrgUnitIds.length > 0 ? { orgUnitIds: scopeOrgUnitIds } : {}),
    ...(scopeProjectKey ? { projectKey: scopeProjectKey } : {}),
    timeoutMs: options.timeoutMs ?? BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS,
  }, { forceRefresh: options.forceRefresh }).catch(() => null);

  if (!index) return { index: null };
  const binding = buildCloudSkillDocsBinding({
    sharedMachineAuthority,
    token: credentials.token,
    epoch,
  });
  return { index, ...(binding ? { binding } : {}) };
}

async function buildTransportStartupMemoryForBootstrap(
  namespace: ContextNamespace,
  projectDir?: string,
  sessionId?: string,
  providerId?: string,
  serverId?: string,
  trustedOwnerId?: string,
  includeCloudSkillDocs = true,
  actorHistoryIsolated = false,
): Promise<TransportMemoryRecallArtifact | undefined> {
  const credentials = getSharedContextRuntimeCredentials();
  const acl = createSharedMemoryAclSignal();
  let remoteStartupVerified = false;
  let remoteItems: MemorySearchResultItem[] = [];
  let cloudSkillDocsResult: { index: CloudSkillDocIndexResponse | null; binding?: CloudSkillDocsBinding } = {
    index: null,
    binding: undefined,
  };
  let externalMcpResult: { catalog: ExternalMcpExtensionsHintCatalog | null; binding?: ExternalMcpExtensionsHintBinding } = {
    catalog: null,
    binding: undefined,
  };
  try {
    const [fetchedRemote, fetchedDocs, fetchedExternalMcp] = await Promise.all([
      credentials
        ? fetchBackendStartupMemoryItems(credentials, namespace, STARTUP_MEMORY_TOTAL_LIMIT, { timeoutMs: BOOTSTRAP_BACKEND_FETCH_TIMEOUT_MS })
            .then((items) => {
              if (acl.signal.aborted || getSharedMemoryAclEpoch() !== acl.epoch) return [];
              remoteStartupVerified = true;
              return items;
            })
            .catch(() => [])
        : Promise.resolve([] as MemorySearchResultItem[]),
      includeCloudSkillDocs
        ? fetchTurnScopedCloudSkillDocs({ sessionId, actorHistoryIsolated, contextNamespace: namespace })
        : Promise.resolve({ index: null, binding: undefined }),
      fetchTurnScopedExternalMcpHint({ sessionId }),
    ]);
    if (!acl.signal.aborted && getSharedMemoryAclEpoch() === acl.epoch) {
      remoteItems = fetchedRemote;
      cloudSkillDocsResult = fetchedDocs;
      externalMcpResult = fetchedExternalMcp;
    }
  } finally {
    acl.cleanup();
  }
  const effectiveNamespace = isEnterpriseSharedScope(namespace.scope) && !remoteStartupVerified
    ? { ...namespace, scope: 'personal' as const }
    : namespace;
  return buildTransportStartupMemory(effectiveNamespace, {
    projectDir,
    sessionId,
    providerId,
    serverId,
    trustedOwnerId,
    includeCloudSkillDocs,
    actorHistoryIsolated,
    remoteItems,
    expectedAclEpoch: acl.epoch,
    cloudSkillDocsIndex: cloudSkillDocsResult.index,
    ...(cloudSkillDocsResult.binding ? { cloudSkillDocsBinding: cloudSkillDocsResult.binding } : {}),
    externalMcpExtensionsCatalog: externalMcpResult.catalog,
    ...(externalMcpResult.binding ? { externalMcpExtensionsBinding: externalMcpResult.binding } : {}),
  });
}

export async function buildTransportStartupMemory(
  namespace: ContextNamespace,
  limitOrOptions: number | {
    limit?: number;
    projectDir?: string;
    homeDir?: string;
    sessionId?: string;
    providerId?: string;
    serverId?: string;
    trustedOwnerId?: string;
    skillsFeatureEnabled?: boolean;
    /** Cold restore: refresh only current managed Skill metadata/policy. */
    managedSkillsOnly?: boolean;
    includeManagedSkills?: boolean;
    includeCloudSkillDocs?: boolean;
    includeExternalMcpHint?: boolean;
    actorHistoryIsolated?: boolean;
    remoteItems?: readonly MemorySearchResultItem[];
    expectedAclEpoch?: number;
    cloudSkillDocsIndex?: CloudSkillDocIndexResponse | null;
    cloudSkillDocsBinding?: CloudSkillDocsBinding;
    externalMcpExtensionsCatalog?: ExternalMcpExtensionsHintCatalog | null;
    externalMcpExtensionsBinding?: ExternalMcpExtensionsHintBinding;
    turnOrigin?: CanonicalCloudTurnAuthority;
  } = STARTUP_MEMORY_TOTAL_LIMIT,
): Promise<TransportMemoryRecallArtifact | undefined> {
  try {
    const options = typeof limitOrOptions === 'number'
      ? { limit: limitOrOptions }
      : limitOrOptions;
    const startAclEpoch = options.expectedAclEpoch ?? getSharedMemoryAclEpoch();
    const limit = options.limit ?? STARTUP_MEMORY_TOTAL_LIMIT;
    // Every startup-memory caller goes through here, including the first-
    // dispatch fallback that runs when the bootstrap produced nothing. With
    // injection turned off for the project only managed Skills may survive.
    const managedSkillsOnly = options.managedSkillsOnly === true
      || !isMemoryDaemonEnabled()
      || !(await isMemoryInjectionEnabled(namespace).catch(() => true));
    const isSharedNamespace = isEnterpriseSharedScope(namespace.scope);
    const remoteItems = (managedSkillsOnly || getSharedMemoryAclEpoch() !== startAclEpoch)
      ? []
      : (options.remoteItems ?? []).filter((item) => (
          matchesContextConsumerNamespace({
            scope: item.scope as ContextNamespace['scope'],
            projectId: item.projectId,
            ...(item.userId ? { userId: item.userId } : {}),
            ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
            ...(item.enterpriseId ? { enterpriseId: item.enterpriseId } : {}),
          }, namespace)
        ));
    for (const item of remoteItems) {
      if (item.type === 'processed' && item.originServerId) {
        projectionOwnerCache.set(item.id, item.originServerId);
      }
    }
    const remoteIds = new Set(remoteItems.map((item) => item.id));
    const selectionOptions = { totalLimit: limit, extraItems: remoteItems };
    // Startup memory selection runs in the context-store worker (bounded L3
    // RPC), off the daemon main thread; falls back to the in-process selection
    // when the worker is not warm so startup never blocks the post-ack dispatch.
    const [rawProcessedItems, rawObservationItems, cloudSkillDocsResult, externalMcpResult] = await Promise.all([
      managedSkillsOnly
        ? Promise.resolve([] as MemorySearchResultItem[])
        : isSharedNamespace && remoteItems.length === 0
          ? Promise.resolve([] as MemorySearchResultItem[])
          : selectStartupMemoryForBootstrap(namespace, selectionOptions).catch(() => remoteItems),
      managedSkillsOnly
        ? Promise.resolve([] as MemorySearchResultItem[])
        : selectStartupObservationItems(namespace).catch(() => []),
      options.includeCloudSkillDocs === false
        ? Promise.resolve({ index: null, binding: undefined })
        : options.cloudSkillDocsIndex !== undefined
        ? Promise.resolve({
            index: options.cloudSkillDocsIndex,
            binding: options.cloudSkillDocsBinding,
          })
        : fetchTurnScopedCloudSkillDocs({
            sessionId: options.sessionId,
            actorHistoryIsolated: options.actorHistoryIsolated,
            contextNamespace: namespace,
            ...(options.turnOrigin ? { turnOrigin: options.turnOrigin } : {}),
          }),
      options.includeExternalMcpHint === false
        ? Promise.resolve({ catalog: null, binding: undefined })
        : options.externalMcpExtensionsCatalog !== undefined
        ? Promise.resolve({
            catalog: options.externalMcpExtensionsCatalog,
            binding: options.externalMcpExtensionsBinding,
          })
        : fetchTurnScopedExternalMcpHint({
            sessionId: options.sessionId,
            ...(options.turnOrigin ? { turnOrigin: options.turnOrigin } : {}),
          }),
    ]);
    const aclInvalidatedMidFlight = getSharedMemoryAclEpoch() !== startAclEpoch;
    const processedItems = rawProcessedItems.filter((item) => {
      if (aclInvalidatedMidFlight && (isEnterpriseSharedScope(item.scope) || remoteIds.has(item.id))) {
        return false;
      }
      if (isSharedNamespace && !remoteIds.has(item.id)) {
        return false;
      }
      return true;
    });
    const observationItems = rawObservationItems.filter((item) => !isEnterpriseSharedScope(item.scope));
    const cloudSkillDocsIndex = aclInvalidatedMidFlight ? null : cloudSkillDocsResult.index;
    const cloudSkillDocsBinding = aclInvalidatedMidFlight ? undefined : cloudSkillDocsResult.binding;
    const externalMcpExtensionsCatalog = aclInvalidatedMidFlight ? null : externalMcpResult.catalog;
    const externalMcpExtensionsBinding = aclInvalidatedMidFlight ? undefined : externalMcpResult.binding;
    const memoryById = new Map([...processedItems, ...observationItems].map((item) => [item.id, item]));
    const processedById = new Map(processedItems.map((item) => [item.id, item]));
    const skillCandidates = options.includeManagedSkills === false
      ? []
      : collectSkillStartupCandidates({
      namespace,
      projectDir: options.projectDir,
      homeDir: options.homeDir,
      sessionId: options.sessionId,
      providerId: options.providerId,
      serverId: options.serverId,
      trustedOwnerId: options.trustedOwnerId
        ?? (options.serverId ? getAuthenticatedCapabilityOwner(options.serverId) : undefined),
      featureEnabled: options.skillsFeatureEnabled,
    });
    const selected = selectStartupMemoryByPolicy([
      ...processedItems.map(memorySearchItemToStartupCandidate),
      ...observationItems.map(memorySearchItemToStartupCandidate),
      ...skillCandidates,
    ]);
    const selectedCandidates = selected.selected.slice(0, limit);
    const items = selectedCandidates.map((candidate) => {
      const processed = processedById.get(candidate.id);
      if (processed) {
        return toTransportMemoryRecallItem(processed, remoteIds.has(processed.id) ? 'remote_processed' : 'local_processed');
      }
      const memory = memoryById.get(candidate.id);
      if (memory) return toTransportMemoryRecallItem(memory, 'local_processed');
      return startupCandidateToTransportMemoryRecallItem(candidate, namespace);
    });
    const managedSkills = selectedCandidates
      .filter((candidate) => candidate.source === 'skill')
      .map((candidate) => ({ id: candidate.id, text: candidate.text }));
    const cloudSkillDocsText = cloudSkillDocsIndex
      ? buildStartupCloudSkillDocsText(cloudSkillDocsIndex)
      : '';
    const externalMcpExtensionsText = externalMcpExtensionsCatalog
      ? buildExternalMcpExtensionsHintText(externalMcpExtensionsCatalog)
      : '';
    // Note: The stable `<important-memories>` prefix is now owned by
    // `TransportSessionRuntime` at session_start / compact / model_switch / clear
    // boundaries so it deducts the exact final rendered Identity tokens from the
    // combined 10,000-token budget and survives remote-authority turns.
    if (items.length === 0 && managedSkills.length === 0 && !cloudSkillDocsText && !externalMcpExtensionsText) return undefined;
    const sourceKind = resolveStartupMemorySourceKind(items);
    const renderedBase = renderStartupMemoryText(selectedCandidates, memoryById);
    const injectedText = [renderedBase, cloudSkillDocsText, externalMcpExtensionsText].filter(Boolean).join('\n\n');
    return {
      reason: 'startup',
      runtimeFamily: 'transport',
      authoritySource: sourceKind === 'remote_processed' ? 'processed_remote' : 'processed_local',
      sourceKind,
      injectionSurface: 'message-preamble',
      items,
      injectedText,
      startupBaseText: renderedBase,
      ...(managedSkillsOnly ? { managedSkillsOnly: true } : {}),
      ...(managedSkills.length > 0 ? { managedSkills } : {}),
      ...(cloudSkillDocsText && cloudSkillDocsIndex ? {
        cloudSkillDocsIndex,
        ...(cloudSkillDocsBinding ? { cloudSkillDocsBinding } : {}),
      } : {}),
      ...(externalMcpExtensionsText && externalMcpExtensionsCatalog ? {
        externalMcpExtensionsCatalog,
        ...(externalMcpExtensionsBinding ? { externalMcpExtensionsBinding } : {}),
      } : {}),
    };
  } catch {
    return undefined;
  }
}

function resolveStartupMemorySourceKind(items: readonly TransportMemoryRecallItem[]): MemoryRecallSourceKind {
  const hasRemote = items.some((item) => item.sourceKind === 'remote_processed');
  const hasLocal = items.some((item) => item.sourceKind !== 'remote_processed');
  if (hasRemote && hasLocal) return 'mixed_processed';
  if (hasRemote) return 'remote_processed';
  return 'local_processed';
}

function memorySearchItemToStartupCandidate(item: MemorySearchResultItem): StartupMemoryCandidate {
  if (item.type === 'observation') {
    return {
      id: item.id,
      source: item.observationClass === 'preference' ? 'preference' : 'user_context',
      text: item.summary,
      updatedAt: item.updatedAt ?? item.createdAt,
      fingerprint: `observation\u0000${item.observationClass ?? 'note'}\u0000${item.summary}`,
    };
  }
  return {
    id: item.id,
    source: item.projectionClass === 'durable_memory_candidate' ? 'durable' : 'recent',
    text: item.summary,
    updatedAt: item.updatedAt ?? item.createdAt,
    fingerprint: `${item.projectionClass ?? 'recent_summary'}\u0000${item.summary}`,
  };
}

function startupCandidateToTransportMemoryRecallItem(
  candidate: StartupMemoryCandidate,
  namespace: ContextNamespace,
): TransportMemoryRecallItem {
  return {
    id: candidate.id,
    type: 'processed',
    projectId: namespace.projectId ?? namespace.userId ?? namespace.enterpriseId ?? 'memory',
    scope: namespace.scope,
    ...(namespace.enterpriseId ? { enterpriseId: namespace.enterpriseId } : {}),
    ...(namespace.workspaceId ? { workspaceId: namespace.workspaceId } : {}),
    ...(namespace.userId ? { userId: namespace.userId } : {}),
    summary: candidate.text,
    ...(typeof candidate.updatedAt === 'number' ? { updatedAt: candidate.updatedAt } : {}),
  };
}

function toTransportMemoryRecallItem(item: MemorySearchResultItem, sourceKind: MemoryRecallSourceKind = 'local_processed'): TransportMemoryRecallItem {
  return {
    id: item.id,
    type: item.type === 'observation' ? 'observation' : 'processed',
    projectId: item.projectId,
    scope: item.scope,
    ...(item.enterpriseId ? { enterpriseId: item.enterpriseId } : {}),
    ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
    ...(item.userId ? { userId: item.userId } : {}),
    summary: item.summary,
    ...(item.projectionClass ? { projectionClass: item.projectionClass } : {}),
    ...(typeof item.hitCount === 'number' ? { hitCount: item.hitCount } : {}),
    ...(typeof item.lastUsedAt === 'number' ? { lastUsedAt: item.lastUsedAt } : {}),
    ...(item.status ? { status: item.status } : {}),
    ...(typeof item.relevanceScore === 'number' ? { relevanceScore: item.relevanceScore } : {}),
    ...(typeof item.createdAt === 'number' ? { createdAt: item.createdAt } : {}),
    ...(typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
    sourceKind,
  };
}

function renderStartupMemoryText(
  selected: readonly StartupMemoryCandidate[],
  memoryById: ReadonlyMap<string, MemorySearchResultItem>,
): string {
  const memoryItems = selected
    .map((candidate) => memoryById.get(candidate.id))
    .filter((item): item is MemorySearchResultItem => !!item)
    .filter((item) => item.type === 'processed')
    .map((item) => toTransportMemoryRecallItem(item));
  const observationItems = selected
    .map((candidate) => memoryById.get(candidate.id))
    .filter((item): item is MemorySearchResultItem => !!item)
    .filter((item) => item.type === 'observation');
  const sections: string[] = [];
  if (memoryItems.length > 0) {
    sections.push(buildStartupProjectMemoryText(attachMemoryShortRefs(memoryItems)));
  }
  if (observationItems.length > 0) {
    sections.push(renderStartupObservationIndexText(observationItems));
  }
  const skillBlocks = selected.filter((candidate) => candidate.source === 'skill');
  if (skillBlocks.length > 0) {
    sections.push(renderStartupManagedSkillsText(skillBlocks));
  }
  return sections.join('\n\n');
}

function renderStartupObservationIndexText(items: readonly MemorySearchResultItem[]): string {
  return [
    '# Persistent memory index (reference only)',
    '<persistent-memory-index advisory="true">',
    'These are trusted saved observations or preferences. The ref is a compact handle; use the available memory source-expansion tool with { "ref": "obs:..." } for exact wording, or the available memory-search tool for a full sourceLookup. Use exact callable names from the current tool list.',
    ...items.map((item) => {
      const label = item.observationClass === 'preference' ? 'preference' : 'observation';
      const namespace: ContextNamespace = {
        scope: item.scope as ContextNamespace['scope'],
        projectId: item.projectId,
        userId: item.userId,
        workspaceId: item.workspaceId,
        enterpriseId: item.enterpriseId,
      };
      const ref = registerMemoryShortRef({ kind: 'observation', id: item.id, namespace });
      return `- [${label}] ${formatRelatedPastWorkSummary(item.summary, 240)} (ref: ${ref})`;
    }),
    '</persistent-memory-index>',
  ].join('\n');
}

function parseExplicitContextNamespace(
  transportConfig?: Record<string, unknown> | null,
): ContextNamespace | undefined {
  const candidate = extractNamespaceCandidate(transportConfig);
  if (!candidate || typeof candidate !== 'object') return undefined;
  const scope = typeof candidate.scope === 'string' ? candidate.scope : undefined;
  const projectId = typeof candidate.projectId === 'string' ? candidate.projectId.trim() : '';
  if (!isContextScope(scope) || !projectId) return undefined;
  return {
    scope,
    projectId,
    ...(typeof candidate.userId === 'string' && candidate.userId.trim() ? { userId: candidate.userId.trim() } : {}),
    ...(typeof candidate.workspaceId === 'string' && candidate.workspaceId.trim() ? { workspaceId: candidate.workspaceId.trim() } : {}),
    ...(typeof candidate.enterpriseId === 'string' && candidate.enterpriseId.trim() ? { enterpriseId: candidate.enterpriseId.trim() } : {}),
  };
}

function extractNamespaceCandidate(
  transportConfig?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (!transportConfig) return undefined;
  const direct = transportConfig.sharedContextNamespace;
  if (direct && typeof direct === 'object') return direct as Record<string, unknown>;
  const sharedContext = transportConfig.sharedContext;
  if (sharedContext && typeof sharedContext === 'object') {
    const nested = (sharedContext as Record<string, unknown>).namespace;
    if (nested && typeof nested === 'object') return nested as Record<string, unknown>;
  }
  return undefined;
}

function isContextScope(value: string | undefined): value is ContextNamespace['scope'] {
  return isMemoryScope(value);
}
