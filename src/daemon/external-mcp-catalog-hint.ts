import { createHash } from 'node:crypto';
import {
  EXTERNAL_MCP_HINT_CACHE_TTL_MS,
  EXTERNAL_MCP_HINT_EMPTY_FINGERPRINT_SENTINEL,
  EXTERNAL_MCP_HINT_FETCH_TIMEOUT_MS,
  buildExternalMcpExtensionsHintCatalog,
  buildExternalMcpExtensionsHintText,
  type ExternalMcpExtensionsHintBinding,
  type ExternalMcpExtensionsHintCatalog,
} from '../../shared/external-mcp-hint.js';
import {
  MCP_EXTENSIONS_API_PATH,
  type RemoteMcpExtensionCatalogResponse,
} from '../../shared/mcp-extensions.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { getSharedContextRuntimeCredentials } from '../context/shared-context-runtime.js';
import { getSession } from '../store/session-store.js';
import {
  getSharedMemoryAclEpoch,
  onSharedMemoryAclInvalidated,
} from './shared-context-acl-state.js';
import { isSharedMachineAuthorityInvalidationResponse } from './shared-machine-authority.js';
import { readProcessSharedMachineAuthority } from './shared-machine-authority-context.js';

const MAX_CACHE_ENTRIES = 64;

interface CachedHintEntry {
  catalog: ExternalMcpExtensionsHintCatalog;
  expiresAt: number;
  epoch: string;
  aclEpoch: number;
}

const hintCache = new Map<string, CachedHintEntry>();
const hintInflight = new Map<string, Promise<ExternalMcpExtensionsHintCatalog | null>>();
let inProcessGlobalEpoch = 0;
const inProcessServerEpochs = new Map<string, number>();

onSharedMemoryAclInvalidated(() => {
  inProcessGlobalEpoch += 1;
  hintCache.clear();
  hintInflight.clear();
});

export function computeExternalMcpHintAuthorityDigest(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
}

export function computeExternalMcpHintFingerprint(
  actorScopeKey: string,
  renderedText: string,
  isEmpty = false,
): string {
  return createHash('sha256')
    .update(`${actorScopeKey}\0${isEmpty ? EXTERNAL_MCP_HINT_EMPTY_FINGERPRINT_SENTINEL : renderedText}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

export function readExternalMcpHintCacheEpoch(serverId: string): string {
  const cleanServerId = serverId.trim();
  const serverEpoch = inProcessServerEpochs.get(cleanServerId) ?? 0;
  return `${inProcessGlobalEpoch}:${serverEpoch}`;
}

export function invalidateExternalMcpHintCache(serverId?: string): void {
  const cleanServerId = serverId?.trim();
  if (!cleanServerId) {
    inProcessGlobalEpoch += 1;
    hintCache.clear();
    hintInflight.clear();
    return;
  }
  inProcessServerEpochs.set(cleanServerId, (inProcessServerEpochs.get(cleanServerId) ?? 0) + 1);
  const marker = `::${cleanServerId}::`;
  for (const key of hintCache.keys()) {
    if (key.includes(marker)) hintCache.delete(key);
  }
  for (const key of hintInflight.keys()) {
    if (key.includes(marker)) hintInflight.delete(key);
  }
}

export function __clearExternalMcpHintCacheForTests(): void {
  inProcessGlobalEpoch = 0;
  inProcessServerEpochs.clear();
  hintCache.clear();
  hintInflight.clear();
}

export interface CanonicalExternalMcpTurnAuthority {
  state: 'owner' | 'participant' | 'mixed' | 'none';
  authority: string | null;
}

export function buildExternalMcpExtensionsBinding(params: {
  sharedMachineAuthority?: string | null;
  token?: string | null;
  epoch?: string;
}): ExternalMcpExtensionsHintBinding | undefined {
  const sma = params.sharedMachineAuthority?.trim();
  if (sma) {
    return {
      actorKind: 'participant',
      authorityDigest: computeExternalMcpHintAuthorityDigest(sma),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
    };
  }
  const token = params.token?.trim();
  if (!token) return undefined;
  return {
    actorKind: 'owner',
    authorityDigest: computeExternalMcpHintAuthorityDigest(token),
    ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
  };
}

export function buildExpectedExternalMcpExtensionsBinding(
  turnOrigin: CanonicalExternalMcpTurnAuthority,
): ExternalMcpExtensionsHintBinding | null | undefined {
  if (turnOrigin.state === 'mixed') return null;
  if (turnOrigin.state === 'participant') {
    const sma = turnOrigin.authority?.trim();
    if (!sma) return null;
    return {
      actorKind: 'participant',
      authorityDigest: computeExternalMcpHintAuthorityDigest(sma),
    };
  }
  const credentials = getSharedContextRuntimeCredentials();
  if (!credentials?.token?.trim()) return undefined;
  return {
    actorKind: 'owner',
    authorityDigest: computeExternalMcpHintAuthorityDigest(credentials.token),
  };
}

export function isSameExternalMcpBinding(
  a: ExternalMcpExtensionsHintBinding | null | undefined,
  b: ExternalMcpExtensionsHintBinding | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.actorKind === b.actorKind && a.authorityDigest === b.authorityDigest;
}

function buildCacheKey(params: {
  serverUrl: string;
  serverId: string;
  actorKind: 'owner' | 'participant';
  authorityDigest: string;
  epoch: string;
}): string {
  const baseUrl = params.serverUrl.trim().replace(/\/+$/, '');
  return `${baseUrl}::${params.serverId.trim()}::${params.actorKind}::${params.authorityDigest}::${params.epoch}`;
}

function rememberCachedEntry(cacheKey: string, entry: CachedHintEntry): void {
  if (hintCache.has(cacheKey)) {
    hintCache.delete(cacheKey);
  } else if (hintCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = hintCache.keys().next().value;
    if (oldestKey !== undefined) hintCache.delete(oldestKey);
  }
  hintCache.set(cacheKey, entry);
}

function isValidCatalogResponse(raw: unknown): raw is RemoteMcpExtensionCatalogResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return Array.isArray(obj.tools) && (obj.groups === undefined || Array.isArray(obj.groups));
}

export async function fetchTurnScopedExternalMcpHint(options: {
  sessionId?: string;
  turnOrigin?: CanonicalExternalMcpTurnAuthority;
  forceRefresh?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
} = {}): Promise<{
  catalog: ExternalMcpExtensionsHintCatalog | null;
  binding?: ExternalMcpExtensionsHintBinding;
}> {
  const credentials = getSharedContextRuntimeCredentials();
  if (!credentials?.workerUrl || !credentials.serverId || !credentials.token) {
    return { catalog: null };
  }

  let sharedMachineAuthority: string | undefined;
  if (options.turnOrigin) {
    if (options.turnOrigin.state === 'mixed') return { catalog: null };
    if (options.turnOrigin.state === 'participant') {
      const canonical = options.turnOrigin.authority?.trim();
      if (!canonical) return { catalog: null };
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
        if (sma.required && !sma.authority) return { catalog: null };
        if (sma.authority) sharedMachineAuthority = sma.authority;
      }
    } catch {
      // Session store unavailable in isolated unit tests; continue with daemon credential.
    }
  }

  const serverId = credentials.serverId.trim();
  const serverUrl = credentials.workerUrl.trim().replace(/\/+$/, '');
  const epoch = readExternalMcpHintCacheEpoch(serverId);
  const startAclEpoch = getSharedMemoryAclEpoch();
  const binding = buildExternalMcpExtensionsBinding({
    sharedMachineAuthority,
    token: credentials.token,
    epoch,
  });
  if (!binding) return { catalog: null };

  const now = options.now ?? Date.now;
  const cacheKey = buildCacheKey({
    serverUrl,
    serverId,
    actorKind: binding.actorKind,
    authorityDigest: binding.authorityDigest,
    epoch,
  });

  if (!options.forceRefresh) {
    const cached = hintCache.get(cacheKey);
    if (cached && cached.epoch === epoch && cached.aclEpoch === startAclEpoch && cached.expiresAt > now()) {
      return { catalog: cached.catalog, binding };
    }
    const existing = hintInflight.get(cacheKey);
    if (existing) {
      const catalog = await existing.catch(() => null);
      if (!catalog || readExternalMcpHintCacheEpoch(serverId) !== epoch || getSharedMemoryAclEpoch() !== startAclEpoch) {
        return { catalog: null };
      }
      return { catalog, binding };
    }
  }

  const effectiveTimeoutMs = Math.min(
    Math.max(
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : EXTERNAL_MCP_HINT_FETCH_TIMEOUT_MS,
      50,
    ),
    EXTERNAL_MCP_HINT_FETCH_TIMEOUT_MS,
  );
  const fetchFn = options.fetchImpl ?? fetch;

  const task = (async (): Promise<ExternalMcpExtensionsHintCatalog | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, effectiveTimeoutMs);
    timer.unref?.();
    try {
      const url = `${serverUrl}${MCP_EXTENSIONS_API_PATH}?serverId=${encodeURIComponent(serverId)}`;
      const headers = daemonServerAuthHeaders({
        serverId,
        token: credentials.token,
        ...(sharedMachineAuthority ? { sharedMachineAuthority } : {}),
      });
      const res = await fetchFn(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (isSharedMachineAuthorityInvalidationResponse(res)) {
        invalidateExternalMcpHintCache(serverId);
        return null;
      }
      if (!res.ok) {
        return null;
      }
      const raw = await res.json().catch(() => null);
      if (!isValidCatalogResponse(raw)) {
        return null;
      }
      if (readExternalMcpHintCacheEpoch(serverId) !== epoch || getSharedMemoryAclEpoch() !== startAclEpoch) {
        return null;
      }
      const catalog = buildExternalMcpExtensionsHintCatalog(raw);
      rememberCachedEntry(cacheKey, {
        catalog,
        expiresAt: now() + EXTERNAL_MCP_HINT_CACHE_TTL_MS,
        epoch,
        aclEpoch: startAclEpoch,
      });
      return catalog;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();

  if (!options.forceRefresh) {
    hintInflight.set(cacheKey, task);
  }
  try {
    const catalog = await task;
    if (!catalog || readExternalMcpHintCacheEpoch(serverId) !== epoch || getSharedMemoryAclEpoch() !== startAclEpoch) {
      return { catalog: null };
    }
    return { catalog, binding };
  } finally {
    if (hintInflight.get(cacheKey) === task) {
      hintInflight.delete(cacheKey);
    }
  }
}

export interface ExternalMcpHintActorDeliveryState {
  fingerprint: string;
  epoch: string | null;
  lastVerifiedAt: number;
  hadNonEmpty: boolean;
}

export interface PendingExternalMcpHintCommit {
  actorKey: string;
  fingerprint: string;
  epoch: string | null;
  verifiedAt: number;
  hadNonEmpty: boolean;
}

export function hasExternalMcpHintInStartupArtifact(
  artifact: { externalMcpExtensionsCatalog?: ExternalMcpExtensionsHintCatalog; externalMcpExtensionsReplacePrevious?: boolean } | null | undefined,
): boolean {
  if (!artifact?.externalMcpExtensionsCatalog) return false;
  return Boolean(buildExternalMcpExtensionsHintText(artifact.externalMcpExtensionsCatalog, {
    replacePrevious: artifact.externalMcpExtensionsReplacePrevious,
  }));
}

export interface ReconcileExternalMcpHintParams {
  actorKey: string | null;
  turnOrigin: CanonicalExternalMcpTurnAuthority;
  serverId: string;
  sessionId?: string;
  deliveredByActor: ReadonlyMap<string, ExternalMcpHintActorDeliveryState>;
  bootstrapCatalog?: ExternalMcpExtensionsHintCatalog | null;
  bootstrapBinding?: ExternalMcpExtensionsHintBinding;
  expectedBinding: ExternalMcpExtensionsHintBinding | null | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface ReconcileExternalMcpHintDecision {
  action: 'skip' | 'attach' | 'mark_verified';
  catalog?: ExternalMcpExtensionsHintCatalog;
  binding?: ExternalMcpExtensionsHintBinding;
  replacePrevious?: boolean;
  renderedText?: string;
  pendingCommit?: PendingExternalMcpHintCommit;
  verifiedState?: { actorKey: string; state: ExternalMcpHintActorDeliveryState };
}

export async function reconcileExternalMcpHintDecision(
  params: ReconcileExternalMcpHintParams,
): Promise<ReconcileExternalMcpHintDecision> {
  const now = params.now ?? Date.now;
  if (params.turnOrigin.state === 'mixed' || !params.actorKey || params.expectedBinding === null) {
    return { action: 'skip' };
  }

  const currentEpoch = params.serverId ? readExternalMcpHintCacheEpoch(params.serverId) : undefined;
  const actorEntry = params.deliveredByActor.get(params.actorKey);
  const actorDelivered = Boolean(actorEntry);
  const deliveredHadNonEmpty = actorEntry?.hadNonEmpty === true;
  const epochChanged = Boolean(
    actorDelivered
    && currentEpoch !== undefined
    && actorEntry?.epoch !== null
    && currentEpoch !== actorEntry?.epoch,
  );
  const ttlExpired = Boolean(
    actorDelivered
    && (actorEntry?.lastVerifiedAt == null || (now() - actorEntry.lastVerifiedAt) >= EXTERNAL_MCP_HINT_CACHE_TTL_MS),
  );

  let nextCatalog: ExternalMcpExtensionsHintCatalog | null = null;
  let nextBinding: ExternalMcpExtensionsHintBinding | undefined;

  const bootstrapMatches = !actorDelivered && Boolean(
    params.bootstrapCatalog
    && params.expectedBinding
    && params.bootstrapBinding
    && isSameExternalMcpBinding(params.bootstrapBinding, params.expectedBinding)
    && (currentEpoch === undefined || params.bootstrapBinding.epoch === undefined || params.bootstrapBinding.epoch === currentEpoch),
  );

  if (bootstrapMatches && params.bootstrapCatalog) {
    nextCatalog = params.bootstrapCatalog;
    nextBinding = params.bootstrapBinding;
  } else if (!actorDelivered || epochChanged || ttlExpired) {
    const fresh = await fetchTurnScopedExternalMcpHint({
      sessionId: params.sessionId,
      turnOrigin: params.turnOrigin,
      timeoutMs: params.timeoutMs,
      fetchImpl: params.fetchImpl,
      now,
      ...(epochChanged ? { forceRefresh: true } : {}),
    });
    // Transient failure / 404 / timeout / mid-flight ACL invalidation: fail open
    // without emitting a false revocation notice or wiping previously delivered state.
    if (!fresh.catalog) {
      return { action: 'skip' };
    }
    nextCatalog = fresh.catalog;
    nextBinding = fresh.binding;
  } else {
    return { action: 'skip' };
  }

  const verifiedAt = now();
  const nextEpoch = nextBinding?.epoch ?? currentEpoch ?? null;
  const isRawEmpty = nextCatalog.groups.length === 0;
  const baseText = isRawEmpty ? '' : buildExternalMcpExtensionsHintText(nextCatalog);
  const fingerprint = computeExternalMcpHintFingerprint(params.actorKey, baseText, isRawEmpty);

  if (
    (actorDelivered && fingerprint === actorEntry?.fingerprint)
    || (!actorDelivered && isRawEmpty)
  ) {
    return {
      action: 'mark_verified',
      verifiedState: {
        actorKey: params.actorKey,
        state: {
          fingerprint,
          epoch: nextEpoch,
          lastVerifiedAt: verifiedAt,
          hadNonEmpty: isRawEmpty ? false : deliveredHadNonEmpty,
        },
      },
    };
  }

  const replacePrevious = actorDelivered && deliveredHadNonEmpty;
  const renderedText = buildExternalMcpExtensionsHintText(nextCatalog, { replacePrevious });
  if (!renderedText) {
    return { action: 'skip' };
  }
  return {
    action: 'attach',
    catalog: nextCatalog,
    ...(nextBinding ? { binding: nextBinding } : {}),
    replacePrevious,
    renderedText,
    pendingCommit: {
      actorKey: params.actorKey,
      fingerprint,
      epoch: nextEpoch,
      verifiedAt,
      hadNonEmpty: !isRawEmpty,
    },
  };
}
