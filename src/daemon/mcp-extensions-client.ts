import { createHash } from 'node:crypto';
import type {
  RemoteMcpExtensionCatalogResponse,
  RemoteMcpExtensionInvokeRequest,
  RemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import {
  MCP_EXTENSIONS_API_PATH,
  MCP_EXTENSIONS_INVOKE_API_PATH,
  normalizeRemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import {
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
  EXTERNAL_MCP_RELAY_DEADLINE_BUFFER_MS,
} from '../../shared/external-mcp.js';
import { daemonApiUrl } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { loadCloudDocsDaemonCredential } from './cloud-docs-mcp-deps.js';
import type { DaemonCredential } from './machine-mcp-deps.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonSharedMachineAuthority,
  type RefreshSharedMachineAuthorityFn,
  type TurnAuthorityState,
} from './shared-machine-authority.js';
import { isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import {
  type AclEpochSelector,
  createSharedMemoryAclSignal,
  getCrossProcessAclEpochToken,
  onCrossProcessAclEpochChanged,
  onSharedMemoryAclInvalidated,
} from './shared-context-acl-state.js';

export function extractExternalAclToken(fullToken: string): string {
  const parts = fullToken.split(':');
  return parts.length >= 3 ? parts.slice(2).join(':') : fullToken;
}

export interface AclEpochSnapshot {
  inProcessEpoch: number;
  diskToken: string;
  actorKey: string;
}

export interface CrossProcessAclTracker {
  snapshot: () => AclEpochSnapshot;
  hasChangedSince: (snap: AclEpochSnapshot) => boolean;
  onActorSelected: (sel?: AclEpochSelector) => void;
  checkDiskChange: () => boolean;
  dispose: () => void;
}

export function createCrossProcessAclTracker(
  resolveSelector: () => AclEpochSelector | undefined,
  onInvalidated: (reason: 'acl_invalidated' | 'cross_process_acl_invalidated', selector?: AclEpochSelector) => void,
): CrossProcessAclTracker {
  let inProcessEpoch = 0;
  const seenDiskTokens = new Map<string, string>();
  const actorKeyOf = (sel?: AclEpochSelector): string => sel?.actorUserId?.trim() || '';
  const readDiskToken = (sel?: AclEpochSelector): string => extractExternalAclToken(getCrossProcessAclEpochToken(sel));

  let activeActorKey = actorKeyOf(resolveSelector());
  seenDiskTokens.set(activeActorKey, readDiskToken(resolveSelector()));

  const onActorSelected = (sel?: AclEpochSelector): void => {
    const key = actorKeyOf(sel);
    if (key !== activeActorKey || !seenDiskTokens.has(key)) {
      activeActorKey = key;
      seenDiskTokens.set(key, readDiskToken(sel));
    }
  };

  const checkDiskChange = (): boolean => {
    const sel = resolveSelector();
    const key = actorKeyOf(sel);
    const nextToken = readDiskToken(sel);
    if (key !== activeActorKey) {
      activeActorKey = key;
      seenDiskTokens.set(key, nextToken);
      return false;
    }
    const prevToken = seenDiskTokens.get(key);
    if (prevToken !== undefined && nextToken === prevToken) {
      return false;
    }
    seenDiskTokens.set(key, nextToken);
    return true;
  };

  const unsubInProc = onSharedMemoryAclInvalidated((_epoch, selector) => {
    const currentSel = resolveSelector();
    const currentActor = actorKeyOf(currentSel);
    const targetActor = actorKeyOf(selector);
    if (selector) {
      seenDiskTokens.set(targetActor, readDiskToken(selector));
    }
    if (!targetActor || !currentActor || targetActor === currentActor) {
      inProcessEpoch += 1;
      activeActorKey = currentActor;
      seenDiskTokens.set(currentActor, readDiskToken(currentSel));
      onInvalidated('acl_invalidated', selector);
    }
  });

  const unsubCrossProc = onCrossProcessAclEpochChanged(() => {
    if (checkDiskChange()) {
      onInvalidated('cross_process_acl_invalidated', resolveSelector());
    }
  }, resolveSelector);

  return {
    snapshot: () => {
      const sel = resolveSelector();
      const key = actorKeyOf(sel);
      if (!seenDiskTokens.has(key)) {
        seenDiskTokens.set(key, readDiskToken(sel));
      }
      return {
        inProcessEpoch,
        diskToken: readDiskToken(sel),
        actorKey: key,
      };
    },
    hasChangedSince: (snap) => {
      const sel = resolveSelector();
      return (
        inProcessEpoch !== snap.inProcessEpoch
        || actorKeyOf(sel) !== snap.actorKey
        || readDiskToken(sel) !== snap.diskToken
      );
    },
    onActorSelected,
    checkDiskChange,
    dispose: () => {
      unsubInProc();
      unsubCrossProc();
    },
  };
}

export interface RemoteMcpExtensionInvokeBinding {
  catalogGeneration?: number;
  partitionKey?: string;
  selectionGeneration?: number;
  isCurrent?: () => boolean;
}

export type RemoteMcpExtensionListOutcome =
  | {
      status: 'ok';
      catalog: RemoteMcpExtensionCatalogResponse;
      catalogGeneration?: number;
      partitionKey?: string;
    }
  | { status: 'denied'; httpStatus: number }
  | { status: 'error'; httpStatus?: number; error: string };

export type TurnActorRefreshOutcome = boolean | 'ok' | 'denied' | 'stale';

export interface RemoteMcpExtensionsClient {
  list: () => Promise<RemoteMcpExtensionListOutcome | RemoteMcpExtensionCatalogResponse | null>;
  invoke: (
    req: RemoteMcpExtensionInvokeRequest,
    binding?: RemoteMcpExtensionInvokeBinding,
  ) => Promise<RemoteMcpExtensionInvokeResponse>;
  getEffectiveActorUserId?: () => string | undefined;
  refreshTurnActor?: () => Promise<TurnActorRefreshOutcome>;
  invalidate?: (reason?: string) => void;
  onInvalidated?: (listener: (reason?: string) => void) => () => void;
  dispose?: () => void;
}

export interface RemoteMcpExtensionsClientOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  serverUrl?: string;
  serverId?: string;
  token?: string;
  loadCredential?: (homeDir?: string) => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  loadTurnAuthorityState?: () => Promise<TurnAuthorityState>;
  resolveCallerPartitionKey?: () => string;
  actorUserId?: string;
  resolveActorUserId?: () => string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nodeInvokeTimeoutMs?: number;
  catalogTtlMs?: number;
}

const DEFAULT_REMOTE_MCP_TIMEOUT_MS = 10_000;
export const DEFAULT_REMOTE_MCP_NODE_INVOKE_TIMEOUT_MS =
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS + EXTERNAL_MCP_RELAY_DEADLINE_BUFFER_MS + 5_000;
export const DEFAULT_REMOTE_MCP_CATALOG_TTL_MS = 15_000;
const EMPTY_CATALOG: RemoteMcpExtensionCatalogResponse = { groups: [], tools: [] };

function digestAuthority(authority: string | null): string {
  if (!authority) return 'owner-or-none';
  return createHash('sha256').update(authority).digest('hex');
}

export function createRemoteMcpExtensionsClient(
  options: RemoteMcpExtensionsClientOptions = {},
): RemoteMcpExtensionsClient {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_MCP_TIMEOUT_MS;
  const nodeInvokeTimeoutMs = options.nodeInvokeTimeoutMs ?? DEFAULT_REMOTE_MCP_NODE_INVOKE_TIMEOUT_MS;
  const catalogTtlMs = typeof options.catalogTtlMs === 'number'
    && Number.isFinite(options.catalogTtlMs)
    && options.catalogTtlMs >= 0
    ? options.catalogTtlMs
    : DEFAULT_REMOTE_MCP_CATALOG_TTL_MS;

  let clientGeneration = 0;
  let manualOrAclInvalidationSeq = 0;
  let allInvalidationSeq = 0;
  let authorityStartSeq = 0;
  let authorityCommittedSeq = 0;
  let lastEffectiveActorUserId: string | undefined = options.resolveActorUserId?.()?.trim()
    || options.actorUserId?.trim()
    || undefined;
  let actorStateUnknown = false;
  const listSeqByPartition = new Map<string, number>();
  const cache = new Map<string, {
    aclSnapshot: AclEpochSnapshot;
    clientGeneration: number;
    cachedAt: number;
    catalog: RemoteMcpExtensionCatalogResponse;
  }>();
  const inflightControllers = new Set<AbortController>();
  const invalidationListeners = new Set<(reason?: string) => void>();

  const invalidate = (reason = 'manual'): void => {
    clientGeneration += 1;
    allInvalidationSeq += 1;
    if (reason !== 'actor_changed') {
      manualOrAclInvalidationSeq += 1;
    }
    cache.clear();
    for (const controller of inflightControllers) {
      try {
        controller.abort(new Error(reason));
      } catch {
        // Ignore abort error
      }
    }
    inflightControllers.clear();
    for (const listener of invalidationListeners) {
      try {
        listener(reason);
      } catch {
        // Ignore listener failure
      }
    }
  };

  const resolveStaticActorUserId = (): string | undefined => (
    options.resolveActorUserId?.()?.trim() || options.actorUserId?.trim() || undefined
  );

  const resolveEffectiveActorUserId = (): string | undefined => {
    if (actorStateUnknown) return undefined;
    return options.loadTurnAuthorityState
      ? lastEffectiveActorUserId
      : (resolveStaticActorUserId() ?? lastEffectiveActorUserId);
  };

  const resolveActorSelector = () => {
    const actor = resolveEffectiveActorUserId();
    return actor ? { actorUserId: actor } : undefined;
  };

  const aclTracker = createCrossProcessAclTracker(resolveActorSelector, (reason) => {
    invalidate(reason);
  });

  const isStaleGeneration = (
    startGeneration: number,
    startAclSnapshot: AclEpochSnapshot,
    aclSignal?: AbortSignal,
  ): boolean => (
    Boolean(aclSignal?.aborted)
    || actorStateUnknown
    || clientGeneration !== startGeneration
    || aclTracker.hasChangedSince(startAclSnapshot)
  );

  const resolveCreds = async (): Promise<DaemonCredential | null> => {
    let serverUrl = options.serverUrl?.trim() || env.IMCODES_SERVER_URL?.trim() || '';
    let serverId = options.serverId?.trim() || env.IMCODES_SERVER_ID?.trim() || '';
    let token = options.token?.trim() || env.IMCODES_TOKEN?.trim() || '';
    if (!serverUrl || !serverId || !token) {
      const explicitHome = options.home?.trim() || env.IMCODES_HOME?.trim();
      if (!options.loadCredential && isUnderTestRunner() && !explicitHome) {
        const candidateHome = resolveImcodesHome(env);
        if (isRealImcodesPath(candidateHome)) return null;
      }
      const stored = options.loadCredential
        ? await options.loadCredential(explicitHome || undefined)
        : await loadCloudDocsDaemonCredential(explicitHome || undefined, env);
      if (stored) {
        if (!serverUrl) serverUrl = stored.serverUrl.trim();
        if (!serverId) serverId = stored.serverId.trim();
        if (!token) token = stored.token.trim();
      }
    }
    if (!serverUrl || !serverId || !token) return null;
    return { serverUrl, serverId, token };
  };

  const resolveAuthority = async (): Promise<
    { ok: true; authority: string | null; actorUserId?: string; isParticipantScoped: boolean; actorChanged: boolean }
    | { ok: false; stale: boolean }
  > => {
    const reqAuthSeq = ++authorityStartSeq;
    if (options.loadTurnAuthorityState) {
      try {
        const state = await options.loadTurnAuthorityState();
        if (reqAuthSeq < authorityCommittedSeq) {
          return { ok: false, stale: true };
        }
        authorityCommittedSeq = reqAuthSeq;
        const isParticipantScoped = state.isParticipantScoped || state.actorKind === 'participant';
        const nextActor = isParticipantScoped
          ? (state.actorUserId?.trim() || undefined)
          : resolveStaticActorUserId();
        if (isParticipantScoped && !nextActor) {
          actorStateUnknown = true;
          lastEffectiveActorUserId = undefined;
          invalidate('participant_actor_unknown');
          return { ok: false, stale: false };
        }
        const actorChanged = actorStateUnknown || lastEffectiveActorUserId !== nextActor;
        actorStateUnknown = false;
        lastEffectiveActorUserId = nextActor;
        aclTracker.onActorSelected(nextActor ? { actorUserId: nextActor } : undefined);
        if (actorChanged) {
          invalidate('actor_changed');
        }
        return {
          ok: true,
          authority: state.authority ?? null,
          ...(nextActor ? { actorUserId: nextActor } : {}),
          isParticipantScoped,
          actorChanged,
        };
      } catch {
        if (reqAuthSeq < authorityCommittedSeq) {
          return { ok: false, stale: true };
        }
        authorityCommittedSeq = reqAuthSeq;
        actorStateUnknown = true;
        lastEffectiveActorUserId = undefined;
        invalidate('authority_unavailable');
        return { ok: false, stale: false };
      }
    }
    const staticActor = resolveStaticActorUserId();
    if (!options.loadSharedMachineAuthority) {
      authorityCommittedSeq = Math.max(authorityCommittedSeq, reqAuthSeq);
      const actorChanged = actorStateUnknown || lastEffectiveActorUserId !== staticActor;
      actorStateUnknown = false;
      lastEffectiveActorUserId = staticActor;
      aclTracker.onActorSelected(staticActor ? { actorUserId: staticActor } : undefined);
      if (actorChanged) invalidate('actor_changed');
      return {
        ok: true,
        authority: null,
        ...(staticActor ? { actorUserId: staticActor } : {}),
        isParticipantScoped: false,
        actorChanged,
      };
    }
    try {
      const authority = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
      if (reqAuthSeq < authorityCommittedSeq) {
        return { ok: false, stale: true };
      }
      authorityCommittedSeq = reqAuthSeq;
      const nextStaticActor = resolveStaticActorUserId();
      const actorChanged = actorStateUnknown || lastEffectiveActorUserId !== nextStaticActor;
      actorStateUnknown = false;
      lastEffectiveActorUserId = nextStaticActor;
      aclTracker.onActorSelected(nextStaticActor ? { actorUserId: nextStaticActor } : undefined);
      if (actorChanged) invalidate('actor_changed');
      return {
        ok: true,
        authority: authority ?? null,
        ...(nextStaticActor ? { actorUserId: nextStaticActor } : {}),
        isParticipantScoped: false,
        actorChanged,
      };
    } catch {
      if (reqAuthSeq < authorityCommittedSeq) {
        return { ok: false, stale: true };
      }
      authorityCommittedSeq = reqAuthSeq;
      actorStateUnknown = true;
      lastEffectiveActorUserId = undefined;
      invalidate('authority_unavailable');
      return { ok: false, stale: false };
    }
  };

  const buildHeaders = (creds: DaemonCredential, authority: string | null, hasBody: boolean) =>
    daemonServerAuthHeaders({ ...creds, sharedMachineAuthority: authority }, hasBody ? { 'Content-Type': 'application/json' } : undefined);

  const buildPartitionKey = (
    creds: DaemonCredential,
    auth: { authority: string | null; actorUserId?: string; isParticipantScoped: boolean },
  ): string => JSON.stringify([
    creds.serverUrl,
    creds.serverId,
    options.resolveCallerPartitionKey?.() ?? '',
    auth.actorUserId ?? 'unknown',
    auth.isParticipantScoped ? 'participant' : 'owner',
    digestAuthority(auth.authority),
  ]);

  return {
    getEffectiveActorUserId: () => resolveEffectiveActorUserId(),
    refreshTurnActor: async (): Promise<TurnActorRefreshOutcome> => {
      if (!options.loadTurnAuthorityState && !options.loadSharedMachineAuthority && !options.resolveActorUserId) {
        return actorStateUnknown ? 'denied' : 'ok';
      }
      const res = await resolveAuthority();
      if (res.ok) return 'ok';
      return res.stale ? 'stale' : 'denied';
    },
    invalidate,
    onInvalidated: (listener) => {
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },
    dispose: () => {
      invalidate('disposed');
      aclTracker.dispose();
      invalidationListeners.clear();
    },
    list: async () => {
      const startInvalidationSeq = manualOrAclInvalidationSeq;
      const creds = await resolveCreds();
      if (!creds) {
        cache.clear();
        return { status: 'error', error: 'remote_mcp_extensions_credentials_unavailable' };
      }
      const auth = await resolveAuthority();
      if (!auth.ok) {
        if (auth.stale) {
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        cache.clear();
        return { status: 'error', error: 'remote_mcp_extensions_authority_unavailable' };
      }
      if (manualOrAclInvalidationSeq !== startInvalidationSeq) {
        return { status: 'error', error: 'stale_catalog_discarded' };
      }

      // Capture generation, live actor, and ACL snapshot AFTER authoritative turn resolution so
      // actor transitions never cause this request to abort or stale-discard itself.
      const startGeneration = clientGeneration;
      const actorSel = resolveActorSelector();
      aclTracker.onActorSelected(actorSel);
      const startAclSnap = aclTracker.snapshot();
      const partitionKey = buildPartitionKey(creds, auth);

      const cached = cache.get(partitionKey);
      if (
        cached
        && catalogTtlMs > 0
        && Date.now() - cached.cachedAt < catalogTtlMs
        && !aclTracker.hasChangedSince(cached.aclSnapshot)
        && cached.clientGeneration === startGeneration
      ) {
        return {
          status: 'ok',
          catalog: cached.catalog,
          catalogGeneration: startGeneration,
          partitionKey,
        };
      }

      const reqListSeq = (listSeqByPartition.get(partitionKey) ?? 0) + 1;
      listSeqByPartition.set(partitionKey, reqListSeq);
      const isCurrentForPartition = (): boolean => listSeqByPartition.get(partitionKey) === reqListSeq;

      const timeoutController = new AbortController();
      inflightControllers.add(timeoutController);
      const aclSignal = createSharedMemoryAclSignal(timeoutController.signal, actorSel);
      const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
      timer.unref?.();
      try {
        if (
          !isCurrentForPartition()
          || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
        ) {
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        const url = daemonApiUrl(creds.serverUrl, 'GET', MCP_EXTENSIONS_API_PATH);
        let activePartitionKey = partitionKey;
        let res = await fetchImpl(url, {
          method: 'GET',
          headers: buildHeaders(creds, auth.authority, false),
          signal: aclSignal.signal,
        });
        if (
          !isCurrentForPartition()
          || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
        ) {
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        if (
          res.status === 403
          && !auth.isParticipantScoped
          && auth.authority !== null
          && options.refreshSharedMachineAuthority
        ) {
          const errBody = typeof res.clone === 'function'
            ? await res.clone().json().catch(() => null)
            : await res.json().catch(() => null);
          if (isSharedMachineAuthorityInvalidationResponse(res, errBody)) {
            cache.delete(partitionKey);
            const refreshResult = await options.refreshSharedMachineAuthority(auth.authority);
            if (
              !isCurrentForPartition()
              || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
            ) {
              return { status: 'error', error: 'stale_catalog_discarded' };
            }
            if (refreshResult.retry) {
              activePartitionKey = buildPartitionKey(creds, { ...auth, authority: refreshResult.authority });
              res = await fetchImpl(url, {
                method: 'GET',
                headers: buildHeaders(creds, refreshResult.authority, false),
                signal: aclSignal.signal,
              });
              if (
                !isCurrentForPartition()
                || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
              ) {
                return { status: 'error', error: 'stale_catalog_discarded' };
              }
            }
          }
        }
        // Version skew: older server without /api/mcp/extensions returns 404 -> treat as empty catalog.
        if (res.status === 404) {
          cache.set(activePartitionKey, {
            aclSnapshot: startAclSnap,
            clientGeneration: startGeneration,
            cachedAt: Date.now(),
            catalog: EMPTY_CATALOG,
          });
          return {
            status: 'ok',
            catalog: EMPTY_CATALOG,
            catalogGeneration: startGeneration,
            partitionKey: activePartitionKey,
          };
        }
        if (res.status === 401 || res.status === 403) {
          cache.delete(partitionKey);
          cache.delete(activePartitionKey);
          return { status: 'denied', httpStatus: res.status };
        }
        if (!res.ok) {
          cache.delete(partitionKey);
          cache.delete(activePartitionKey);
          return { status: 'error', httpStatus: res.status, error: `remote_mcp_extension_http_${res.status}` };
        }
        const parsed = (await res.json()) as Partial<RemoteMcpExtensionCatalogResponse> | null;
        if (
          !isCurrentForPartition()
          || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
        ) {
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        const catalog: RemoteMcpExtensionCatalogResponse = {
          groups: Array.isArray(parsed?.groups) ? parsed.groups : [],
          tools: Array.isArray(parsed?.tools) ? parsed.tools : [],
        };
        cache.set(activePartitionKey, {
          aclSnapshot: startAclSnap,
          clientGeneration: startGeneration,
          cachedAt: Date.now(),
          catalog,
        });
        return {
          status: 'ok',
          catalog,
          catalogGeneration: startGeneration,
          partitionKey: activePartitionKey,
        };
      } catch (err) {
        if (isCurrentForPartition() && clientGeneration === startGeneration) {
          cache.delete(partitionKey);
        }
        if (!isCurrentForPartition()) {
          return { status: 'error', error: 'stale_catalog_discarded' };
        }
        return { status: 'error', error: err instanceof Error ? err.message : String(err) };
      } finally {
        clearTimeout(timer);
        aclSignal.cleanup();
        inflightControllers.delete(timeoutController);
      }
    },
    invoke: async (
      req: RemoteMcpExtensionInvokeRequest,
      binding?: RemoteMcpExtensionInvokeBinding,
    ) => {
      // Capture generation, full invalidation sequence (including actor_changed), and ACL
      // snapshot BEFORE awaiting credentials or turn authority, and fail closed if the locked
      // tool selection, catalog generation, or authority partition changes before HTTP send.
      const startGeneration = clientGeneration;
      const startAllInvalidationSeq = allInvalidationSeq;
      const startAclSnap = aclTracker.snapshot();
      const invokeStaleError = (error: string): RemoteMcpExtensionInvokeResponse => ({
        isError: true,
        structuredContent: { status: 'error', error },
        content: [{ type: 'text', text: JSON.stringify({ status: 'error', error }) }],
      });
      const bindingError = (currentPartitionKey?: string): string | null => {
        if (binding?.isCurrent && !binding.isCurrent()) {
          return 'selection_superseded_during_invoke';
        }
        if (binding?.catalogGeneration !== undefined && clientGeneration !== binding.catalogGeneration) {
          return 'catalog_generation_mismatch';
        }
        if (
          currentPartitionKey !== undefined
          && binding?.partitionKey !== undefined
          && currentPartitionKey !== binding.partitionKey
        ) {
          return 'authority_partition_mismatch';
        }
        return null;
      };
      const initialBindingErr = bindingError();
      if (initialBindingErr) {
        return invokeStaleError(initialBindingErr);
      }

      const creds = await resolveCreds();
      if (!creds) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'remote_mcp_extensions_unavailable' }) }],
        };
      }
      const auth = await resolveAuthority();
      if (!auth.ok) {
        return invokeStaleError(auth.stale ? 'acl_invalidated_during_invoke' : 'remote_mcp_extensions_authority_unavailable');
      }
      const currentPartitionKey = buildPartitionKey(creds, auth);
      const postAuthBindingErr = bindingError(currentPartitionKey);
      if (postAuthBindingErr) {
        return invokeStaleError(postAuthBindingErr);
      }
      if (
        allInvalidationSeq !== startAllInvalidationSeq
        || isStaleGeneration(startGeneration, startAclSnap)
      ) {
        return invokeStaleError('acl_invalidated_during_invoke');
      }
      const targetServerId = typeof req.targetServerId === 'string' && req.targetServerId.trim()
        ? req.targetServerId.trim()
        : undefined;
      const invokeTimeoutMs = targetServerId ? nodeInvokeTimeoutMs : timeoutMs;
      const actorSel = resolveActorSelector();
      const timeoutController = new AbortController();
      inflightControllers.add(timeoutController);
      const aclSignal = createSharedMemoryAclSignal(timeoutController.signal, actorSel);
      const timer = setTimeout(() => timeoutController.abort(), invokeTimeoutMs);
      timer.unref?.();
      try {
        const preSendBindingErr = bindingError(currentPartitionKey);
        if (
          preSendBindingErr
          || allInvalidationSeq !== startAllInvalidationSeq
          || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
        ) {
          return invokeStaleError(preSendBindingErr ?? 'acl_invalidated_during_invoke');
        }
        const invokePath = targetServerId
          ? `${MCP_EXTENSIONS_INVOKE_API_PATH}?serverId=${encodeURIComponent(targetServerId)}`
          : MCP_EXTENSIONS_INVOKE_API_PATH;
        const url = daemonApiUrl(creds.serverUrl, 'POST', invokePath);
        let res = await fetchImpl(url, {
          method: 'POST',
          headers: buildHeaders(creds, auth.authority, true),
          body: JSON.stringify(req),
          signal: aclSignal.signal,
        });
        let payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const postSendBindingErr = bindingError(currentPartitionKey);
        if (
          postSendBindingErr
          || allInvalidationSeq !== startAllInvalidationSeq
          || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
        ) {
          return invokeStaleError(postSendBindingErr ?? 'acl_invalidated_during_invoke');
        }
        if (
          res.status === 403
          && !auth.isParticipantScoped
          && auth.authority !== null
          && options.refreshSharedMachineAuthority
          && isSharedMachineAuthorityInvalidationResponse(res, payload)
        ) {
          const refreshResult = await options.refreshSharedMachineAuthority(auth.authority);
          if (
            (binding?.isCurrent && !binding.isCurrent())
            || (binding?.catalogGeneration !== undefined && clientGeneration !== binding.catalogGeneration)
            || allInvalidationSeq !== startAllInvalidationSeq
            || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
          ) {
            return invokeStaleError('acl_invalidated_during_invoke');
          }
          if (refreshResult.retry) {
            res = await fetchImpl(url, {
              method: 'POST',
              headers: buildHeaders(creds, refreshResult.authority, true),
              body: JSON.stringify(req),
              signal: aclSignal.signal,
            });
            payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            if (
              (binding?.isCurrent && !binding.isCurrent())
              || (binding?.catalogGeneration !== undefined && clientGeneration !== binding.catalogGeneration)
              || allInvalidationSeq !== startAllInvalidationSeq
              || isStaleGeneration(startGeneration, startAclSnap, aclSignal.signal)
            ) {
              return invokeStaleError('acl_invalidated_during_invoke');
            }
          }
        }
        if (!res.ok) {
          const message = payload && typeof payload.error === 'string'
            ? payload.error
            : `remote_mcp_extension_http_${res.status}`;
          return {
            isError: true,
            structuredContent: { status: 'error', error: message, httpStatus: res.status },
            content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: message, httpStatus: res.status }) }],
          };
        }
        if (payload && Array.isArray(payload.content)) {
          const normalized = normalizeRemoteMcpExtensionInvokeResponse(payload);
          if (!normalized.ok) {
            return invokeStaleError(normalized.error);
          }
          return normalized.value;
        }
        return {
          structuredContent: payload ?? {},
          content: [{ type: 'text', text: JSON.stringify(payload ?? {}) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          structuredContent: { status: 'error', error: message },
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: message }) }],
        };
      } finally {
        clearTimeout(timer);
        aclSignal.cleanup();
        inflightControllers.delete(timeoutController);
      }
    },
  };
}
