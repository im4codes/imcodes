import { useState, useEffect, useCallback, useRef } from 'preact/hooks';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from '../stores/auth-scope.js';
import { TRANSPORT_MODELS_STORAGE_PREFIX } from '../stores/auth-storage-keys.js';
import type { WsClient } from '../ws-client.js';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_CHINA_MODEL_FALLBACK,
  CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK,
  CODEBUDDY_PROVIDER_IDS,
  isCodeBuddyProviderId,
} from '@shared/codebuddy.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { DOUBAO_CLI_PROVIDER_ID, isDoubaoCliProviderId } from '@shared/doubao-cli.js';
import { TRAE_CLI_PROVIDER_ID, isTraeCliProviderId } from '@shared/trae-cli.js';
import {
  AGY_DEFAULT_MODEL_ID,
  AGY_FALLBACK_MODEL_IDS,
  AGY_SDK_PROVIDER_ID,
} from '@shared/agy-agent.js';
import {
  CLAUDE_CODE_MODEL_IDS,
  DEFAULT_CLAUDE_CODE_MODEL_ID,
  CODEX_MODEL_IDS,
  MUSE_MODEL_IDS,
} from '../../../src/shared/models/options.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '@shared/agent-types.js';

export interface TransportModelInfo {
  id: string;
  name?: string;
  description?: string;
  free?: boolean;
  supportsReasoningEffort?: boolean;
  supportedEffortLevels?: import('@shared/effort-levels.js').TransportEffortLevel[];
}

export function formatTransportModelLabel(
  model: Pick<TransportModelInfo, 'id' | 'name' | 'description'> | string,
): string {
  if (typeof model === 'string') return model;
  const desc = typeof model.description === 'string' ? model.description.trim() : '';
  return desc ? `${model.id} (${desc})` : model.id;
}

export interface TransportModelState {
  models: TransportModelInfo[];
  defaultModel?: string;
  isAuthenticated?: boolean;
  hasLiveCatalog?: boolean;
  loading: boolean;
  error?: string;
}

export interface CachedTransportModelCatalog {
  models: TransportModelInfo[];
  defaultModel?: string;
  isAuthenticated?: boolean;
  hasLiveCatalog?: boolean;
}

const memoryModelCatalogCache = new Map<string, CachedTransportModelCatalog>();
const providerAuthSuccessListeners = new Set<(agentId: string) => void>();
let catalogCacheGeneration = 0;
let authCleanupRegistered = false;

function clearTransportModelMemoryCache(): void {
  catalogCacheGeneration += 1;
  memoryModelCatalogCache.clear();
}

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearTransportModelMemoryCache, { scope: 'memory' });
  registerAuthScopedCleanup(clearTransportModelCache, { scope: 'storage' });
}
ensureAuthCleanup();

function isAuthPrefixedScope(scope: string): boolean {
  const firstSeg = scope.split('\0', 1)[0] ?? '';
  if (!firstSeg.includes('|')) return false;
  if (firstSeg === getCurrentAuthScopeKey()) return true;
  return /^https?%3A%2F%2F/i.test(firstSeg);
}

function extractAuthScopeAndNodeFlag(explicitTargetScope?: string | null): { authScope: string; hasNodeTargetScope: boolean } {
  const scope = explicitTargetScope?.trim() ?? '';
  if (!scope) {
    return { authScope: getCurrentAuthScopeKey(), hasNodeTargetScope: false };
  }
  if (isAuthPrefixedScope(scope)) {
    const sepIdx = scope.indexOf('\0');
    return {
      authScope: sepIdx >= 0 ? scope.slice(0, sepIdx) : scope,
      hasNodeTargetScope: sepIdx >= 0 && scope.slice(sepIdx + 1).trim().length > 0,
    };
  }
  return { authScope: getCurrentAuthScopeKey(), hasNodeTargetScope: true };
}

function getScopedStorageKey(rawKey: string, explicitTargetScope?: string | null): string {
  const scope = explicitTargetScope?.trim() ?? '';
  if (scope && isAuthPrefixedScope(scope) && rawKey.startsWith(`${scope}\0`)) {
    return rawKey;
  }
  const { authScope } = extractAuthScopeAndNodeFlag(scope);
  if (rawKey.startsWith(`${authScope}\0`)) return rawKey;
  return `${authScope}\0${rawKey}`;
}

export function clearTransportModelCache(): void {
  catalogCacheGeneration += 1;
  memoryModelCatalogCache.clear();
  const storage = getSessionStorage();
  if (storage) {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(STORAGE_PREFIX)) keysToRemove.push(k);
      }
      for (const k of keysToRemove) storage.removeItem(k);
    } catch { /* ignore */ }
  }
}

/** Clear cached model catalogs for an agent (or all agents) and trigger live refresh on active pickers. */
export function notifyProviderAuthSucceeded(agentType?: string): void {
  const token = agentType ? `\0${agentType}\0` : '';
  for (const key of [...memoryModelCatalogCache.keys()]) {
    if (!token || key.includes(token)) {
      memoryModelCatalogCache.delete(key);
    }
  }
  const storage = getSessionStorage();
  if (storage) {
    try {
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (key && key.startsWith(STORAGE_PREFIX) && (!token || key.includes(token))) {
          storage.removeItem(key);
        }
      }
    } catch { /* ignore storage errors */ }
  }
  if (agentType) {
    for (const listener of providerAuthSuccessListeners) {
      try { listener(agentType); } catch { /* ignore */ }
    }
  }
}
const STORAGE_PREFIX = TRANSPORT_MODELS_STORAGE_PREFIX;

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
  } catch { /* storage inaccessible */ }
  return null;
}

export function __clearTransportModelCacheForTests(): void {
  clearTransportModelCache();
}

export function getStaticFallbackModels(agentType: string | undefined | null): TransportModelState | null {
  if (!agentType) return null;
  if (agentType === AGY_SDK_PROVIDER_ID) {
    return {
      models: AGY_FALLBACK_MODEL_IDS.map((id) => ({ id })),
      defaultModel: AGY_DEFAULT_MODEL_ID,
      isAuthenticated: true,
      loading: false,
    };
  }
  if (agentType === 'claude-code-sdk' || agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE) {
    return {
      models: CLAUDE_CODE_MODEL_IDS.map((id) => ({ id })),
      defaultModel: DEFAULT_CLAUDE_CODE_MODEL_ID,
      loading: false,
    };
  }
  if (agentType === 'codex-sdk') {
    return {
      models: CODEX_MODEL_IDS.map((id) => ({ id })),
      defaultModel: CODEX_MODEL_IDS[0],
      loading: false,
    };
  }
  if (agentType === 'muse-code-sdk') {
    return {
      models: MUSE_MODEL_IDS.map((id) => ({ id })),
      defaultModel: MUSE_MODEL_IDS[0],
      isAuthenticated: true,
      loading: false,
    };
  }
  if (agentType === CODEBUDDY_PROVIDER_IDS.CHINA) {
    return {
      models: CODEBUDDY_CHINA_MODEL_FALLBACK.map((id) => ({ id })),
      defaultModel: CODEBUDDY_CHINA_DEFAULT_MODEL,
      isAuthenticated: true,
      loading: false,
    };
  }
  if (agentType === CODEBUDDY_PROVIDER_IDS.INTERNATIONAL) {
    return {
      models: CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK.map((id) => ({ id })),
      defaultModel: CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK[0],
      isAuthenticated: true,
      loading: false,
    };
  }
  return null;
}

function validTransportModels(value: unknown): TransportModelInfo[] {
  return Array.isArray(value)
    ? value.filter((model) => model && typeof model.id === 'string' && model.id.trim().length > 0)
    : [];
}

function normalizeCatalog(entry: CachedTransportModelCatalog | null | undefined, agentType?: string | null): CachedTransportModelCatalog | null {
  if (!entry) return null;
  const models = validTransportModels(entry.models);
  if (!models.length) return null;
  const rawDefault = typeof entry.defaultModel === 'string' ? entry.defaultModel.trim() : '';
  const validDefault = rawDefault && models.some((model) => model.id === rawDefault)
    ? rawDefault
    : (agentType === CODEBUDDY_PROVIDER_IDS.CHINA
        ? (models.some((model) => model.id === CODEBUDDY_CHINA_DEFAULT_MODEL) ? CODEBUDDY_CHINA_DEFAULT_MODEL : models[0].id)
        : (rawDefault || undefined));
  return {
    models,
    ...(validDefault ? { defaultModel: validDefault } : {}),
    ...(typeof entry.isAuthenticated === 'boolean' ? { isAuthenticated: entry.isAuthenticated } : {}),
    // Lock AGY's default model to AGY_DEFAULT_MODEL_ID whenever it is present in
    // the catalog so an upstream currentModelId (e.g. gemini-4-carbon-medium)
    // can never steer new sessions away from gemini-helium-high.
    ...(agentType === AGY_SDK_PROVIDER_ID
      && models.some((model) => model.id === AGY_DEFAULT_MODEL_ID)
      ? { defaultModel: AGY_DEFAULT_MODEL_ID }
      : {}),
  };
}

function hasNonEmptyPresetSuffix(catalogIdentity: string): boolean {
  const parts = catalogIdentity.split('\0');
  return parts.length >= 3 && (parts[parts.length - 1]?.trim().length ?? 0) > 0;
}

export function buildTransportModelCatalogIdentity(options: {
  agentType?: string | null;
  ccPreset?: string | null;
  sessionName?: string | null;
  targetScope?: string | null;
}): string {
  const scope = options.targetScope?.trim() ?? '';
  const baseIdentity = `${options.sessionName?.trim() ?? ''}\0${options.agentType ?? ''}\0${options.ccPreset?.trim().toLowerCase() ?? ''}`;
  return scope ? `${scope}\0${baseIdentity}` : baseIdentity;
}

function readStoredCatalogEntry(
  key: string,
  agentType: string | undefined | null,
  storage: Storage | null,
): CachedTransportModelCatalog | null {
  const cached = memoryModelCatalogCache.get(key);
  if (cached) return cached;
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_PREFIX + key);
    const parsed = raw ? normalizeCatalog(JSON.parse(raw), agentType) : null;
    if (parsed) {
      memoryModelCatalogCache.set(key, parsed);
      return parsed;
    }
  } catch { /* corrupt or inaccessible storage: fall through */ }
  return null;
}

export function readCachedTransportModels(
  catalogIdentity: string,
  agentType?: string | null,
  targetScope?: string | null,
): CachedTransportModelCatalog | null {
  ensureAuthCleanup();
  const storage = getSessionStorage();
  const hasPreset = hasNonEmptyPresetSuffix(catalogIdentity);
  const { authScope, hasNodeTargetScope } = extractAuthScopeAndNodeFlag(targetScope);
  // Always isolate catalogs strictly by full catalogIdentity scoped to the
  // active auth identity (never read/write a global unscoped key).
  const key = getScopedStorageKey(catalogIdentity, targetScope);
  const exact = readStoredCatalogEntry(key, agentType, storage);
  if (exact) return { ...exact, hasLiveCatalog: true };
  // Preserve auth-scoped same-provider fallback for unscoped non-preset sessions
  // (e.g. `\0agy-sdk\0` written under the same authScope) without crossing accounts or nodes.
  if (!hasNodeTargetScope && !hasPreset && agentType) {
    const fallbackKey = `${authScope}\0\0${agentType}\0`;
    if (fallbackKey !== key) {
      const providerFallback = readStoredCatalogEntry(fallbackKey, agentType, storage);
      if (providerFallback) return { ...providerFallback, hasLiveCatalog: true };
    }
  }
  // Custom presets resolve their own third-party endpoints and model IDs from
  // the daemon; never synthesize first-party static models on a cold preset cache.
  if (hasPreset) return null;
  const fallback = getStaticFallbackModels(agentType);
  return fallback ? {
    models: fallback.models,
    defaultModel: fallback.defaultModel,
    isAuthenticated: fallback.isAuthenticated,
  } : null;
}

export function writeCachedTransportModels(
  catalogIdentity: string,
  agentType: string | undefined | null,
  entry: CachedTransportModelCatalog,
  targetScope?: string | null,
): void {
  ensureAuthCleanup();
  const catalog = normalizeCatalog(entry, agentType);
  if (!catalog) return;
  const key = getScopedStorageKey(catalogIdentity, targetScope);
  memoryModelCatalogCache.set(key, catalog);
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.setItem(STORAGE_PREFIX + key, JSON.stringify(catalog));
    } catch { /* quota exceeded or storage disabled */ }
  }
}

/** Agent types that support dynamic model discovery via `transport.list_models`. */
export type TransportAgentTypeWithModels = 'claude-code-sdk' | typeof CLAUDE_CODE_CLI_SDK_AGENT_TYPE | 'copilot-sdk' | 'cursor-headless' | 'codex-sdk' | 'opencode-sdk' | 'grok-sdk' | 'kimi-sdk' | 'muse-code-sdk' | typeof HERMES_AGENT_PROVIDER_ID | typeof AGY_SDK_PROVIDER_ID | 'deepseek-harness' | 'pi' | 'qwen' | typeof CODEBUDDY_PROVIDER_IDS.CHINA | typeof CODEBUDDY_PROVIDER_IDS.INTERNATIONAL | typeof TRAE_CLI_PROVIDER_ID | typeof DOUBAO_CLI_PROVIDER_ID;

export function supportsDynamicTransportModels(
  agentType: string | undefined | null,
): agentType is TransportAgentTypeWithModels {
  return agentType === 'claude-code-sdk' || agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE || agentType === 'copilot-sdk' || agentType === 'cursor-headless' || agentType === 'codex-sdk' || agentType === 'opencode-sdk' || agentType === 'grok-sdk' || agentType === 'kimi-sdk' || agentType === 'muse-code-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === AGY_SDK_PROVIDER_ID || agentType === 'deepseek-harness' || agentType === 'pi' || agentType === 'qwen' || isCodeBuddyProviderId(agentType ?? undefined) || isTraeCliProviderId(agentType ?? undefined) || isDoubaoCliProviderId(agentType ?? undefined);
}

/** Fetch and cache the list of available models for a transport agent type.
 *
 *  The daemon has authoritative knowledge of what models the local CLIs / SDKs
 *  expose. Hardcoded suggestions drift; this hook keeps the picker in sync.
 *  The fetch is lazy: pass `undefined`/`null` for `agentType` to suspend it.
 */
function buildInitialModelState(
  catalogIdentity: string,
  agentType: string | undefined | null,
  scope: string,
): TransportModelState {
  if (!supportsDynamicTransportModels(agentType)) {
    return { models: [], loading: false };
  }
  const cached = readCachedTransportModels(catalogIdentity, agentType, scope);
  return {
    models: cached?.models ?? [],
    defaultModel: cached?.defaultModel,
    isAuthenticated: cached?.isAuthenticated,
    hasLiveCatalog: cached?.hasLiveCatalog,
    loading: false,
  };
}

function shouldForceTransportModelsFetch(agentType: string | undefined | null): boolean {
  return agentType === 'grok-sdk'
    || agentType === HERMES_AGENT_PROVIDER_ID
    || agentType === AGY_SDK_PROVIDER_ID
    || agentType === 'opencode-sdk';
}

function dispatchTransportModelsRequest(
  ws: WsClient,
  request: {
    agentType: string;
    sessionName?: string;
    ccPreset?: string;
    force?: boolean;
  },
): string {
  // Component hosts and embedded clients may expose the narrower legacy
  // WsClient surface while they are upgraded independently. Keep model
  // discovery functional there, while the current WsClient owns the
  // production single-flight/rate-limit path.
  if (typeof ws.requestTransportModels === 'function') {
    return ws.requestTransportModels(request);
  }
  const requestId = `models-${request.agentType}-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  ws.send({
    type: TRANSPORT_MSG.LIST_MODELS,
    requestId,
    ...request,
  });
  return requestId;
}

function matchesTransportModelsResponse(
  raw: Record<string, unknown>,
  expected: {
    agentType: string;
    sessionName: string;
    ccPreset: string;
    latestRequestId?: string | null;
  },
): boolean {
  if (raw.type !== TRANSPORT_MSG.MODELS_RESPONSE) return false;
  if (raw.agentType !== expected.agentType) return false;
  if (typeof raw.sessionName === 'string' && raw.sessionName.trim() !== expected.sessionName) return false;
  const replyPreset = typeof raw.ccPreset === 'string' ? raw.ccPreset.trim().toLowerCase() : '';
  if (replyPreset !== expected.ccPreset) return false;
  // Accept matching single-cast responses and legacy broadcasts that omit requestId,
  // while rejecting replies carrying a superseded or foreign requestId.
  const replyId = typeof raw.requestId === 'string' ? raw.requestId.trim() : '';
  if (replyId && expected.latestRequestId && replyId !== expected.latestRequestId) return false;
  return true;
}

export function resolveTransportModelCatalogKey(
  ws: WsClient | null | undefined,
  agentType: string | undefined | null,
  options?: {
    ccPreset?: string | null;
    sessionName?: string | null;
    targetScope?: string | null;
  },
): { scope: string; catalogIdentity: string } {
  const explicitRelayOrigin = ws?.getExternalRelayOrigin?.() ?? null;
  const explicitAccountUserId = ws?.getExplicitAccountUserId?.();
  const baseTargetScope = options?.targetScope?.trim() ?? '';
  const authScope = getCurrentAuthScopeKey(explicitRelayOrigin, explicitAccountUserId);
  const scope = baseTargetScope ? `${authScope}\0${baseTargetScope}` : authScope;
  const catalogIdentity = buildTransportModelCatalogIdentity({
    agentType,
    ccPreset: options?.ccPreset,
    sessionName: options?.sessionName,
    targetScope: scope,
  });
  return { scope, catalogIdentity };
}

export function useTransportModels(
  ws: WsClient | null,
  agentType: string | undefined | null,
  ccPreset?: string | null,
  sessionName?: string | null,
  targetScope?: string | null,
): TransportModelState & { refresh: () => void } {
  ensureAuthCleanup();
  // Session scope (and optional creation-dialog targetScope) are part of
  // catalogue identity: two nodes or shared owner machines can resolve to
  // completely different providers and model sets. Never retain or fall back
  // to another node's entries while switching targets.
  const { scope, catalogIdentity } = resolveTransportModelCatalogKey(ws, agentType, {
    ccPreset,
    sessionName,
    targetScope,
  });
  const [stateEntry, setStateEntry] = useState<{ identity: string; state: TransportModelState }>(() => ({
    identity: catalogIdentity,
    state: buildInitialModelState(catalogIdentity, agentType, scope),
  }));
  const latestRequestId = useRef<string | null>(null);
  const acceptedReplySequence = useRef(0);
  const currentCatalogIdentity = useRef(catalogIdentity);
  const wsConnected = !!ws?.connected;

  const activeState = stateEntry.identity === catalogIdentity
    ? stateEntry.state
    : buildInitialModelState(catalogIdentity, agentType, scope);

  const fetchModels = useCallback(
    (force: boolean) => {
      const providerChanged = currentCatalogIdentity.current !== catalogIdentity;
      currentCatalogIdentity.current = catalogIdentity;
      const cached = readCachedTransportModels(catalogIdentity, agentType, scope);
      const retainCatalog = (loading: boolean, error?: string) => {
        setStateEntry((prev) => {
          const sameIdentity = prev.identity === catalogIdentity && !providerChanged;
          return {
            identity: catalogIdentity,
            state: {
              ...(sameIdentity && prev.state.models.length > 0 ? prev.state : {
                models: cached?.models ?? [],
                defaultModel: cached?.defaultModel,
                isAuthenticated: cached?.isAuthenticated,
                hasLiveCatalog: cached?.hasLiveCatalog,
              }),
              loading,
              error,
            },
          };
        });
      };
      if (!supportsDynamicTransportModels(agentType)) {
        latestRequestId.current = null;
        setStateEntry({ identity: catalogIdentity, state: { models: [], loading: false } });
        return;
      }
      // A refresh can race a disconnect. Keep this target's last good catalog
      // or static fallback; a socket failure is not an authoritative empty list.
      if (!ws || !ws.connected) {
        latestRequestId.current = null;
        retainCatalog(false);
        return;
      }
      // Queue-full responses can arrive synchronously inside the request call.
      // Subscribe before dispatch and do not overwrite a completed response
      // with loading:true after the request method returns.
      latestRequestId.current = null;
      const replySequenceBeforeDispatch = acceptedReplySequence.current;
      let requestId: string;
      try {
        const request = {
          agentType,
          ...(sessionName?.trim() ? { sessionName: sessionName.trim() } : {}),
          ...(ccPreset?.trim() ? { ccPreset: ccPreset.trim() } : {}),
          ...(force ? { force: true } : {}),
        };
        requestId = dispatchTransportModelsRequest(ws, request);
      } catch (err) {
        retainCatalog(false, err instanceof Error ? err.message : String(err));
        return;
      }
      latestRequestId.current = requestId;
      if (acceptedReplySequence.current === replySequenceBeforeDispatch) retainCatalog(true);
    },
    [ws, wsConnected, agentType, ccPreset, sessionName, catalogIdentity, scope],
  );

  useEffect(() => {
    if (!ws) {
      fetchModels(false);
      return;
    }
    if (!supportsDynamicTransportModels(agentType)) {
      setStateEntry({ identity: catalogIdentity, state: { models: [], loading: false } });
      latestRequestId.current = null;
      currentCatalogIdentity.current = catalogIdentity;
      return;
    }

    const startCatalogGen = catalogCacheGeneration;
    const unsub = typeof ws.onMessage === 'function'
      ? ws.onMessage((msg) => {
          if (currentCatalogIdentity.current !== catalogIdentity) return;
          if (catalogCacheGeneration !== startCatalogGen) return;
          const raw = msg as unknown as Record<string, unknown>;
          if (raw.type === DAEMON_MSG.RECONNECTED) {
            fetchModels(false);
            return;
          }
          if (!matchesTransportModelsResponse(raw, {
            agentType,
            sessionName: sessionName?.trim() ?? '',
            ccPreset: ccPreset?.trim().toLowerCase() ?? '',
            latestRequestId: latestRequestId.current,
          })) {
            return;
          }
          acceptedReplySequence.current += 1;
          const responseError = typeof raw.error === 'string' && raw.error.length > 0
            ? raw.error
            : undefined;
          const hasError = Boolean(responseError);
          const catalog = normalizeCatalog({
            models: validTransportModels(raw.models),
            ...(typeof raw.defaultModel === 'string' ? { defaultModel: raw.defaultModel } : {}),
            ...(typeof raw.isAuthenticated === 'boolean' ? { isAuthenticated: raw.isAuthenticated } : {}),
          }, agentType);
          if (!hasError && catalog) {
            writeCachedTransportModels(catalogIdentity, agentType, catalog, scope);
          }
          setStateEntry((prev) => {
            const base = prev.identity === catalogIdentity
              ? prev.state
              : buildInitialModelState(catalogIdentity, agentType, scope);
            const nextCatalog = !hasError
              ? (catalog ?? base)
              : (base.models.length > 0 ? base : (catalog ?? base));
            return {
              identity: catalogIdentity,
              state: {
                ...nextCatalog,
                hasLiveCatalog: !hasError
                  ? Boolean(catalog || base.hasLiveCatalog)
                  : Boolean(base.hasLiveCatalog),
                error: responseError,
                ...(!hasError && !catalog && typeof raw.defaultModel === 'string' ? { defaultModel: raw.defaultModel } : {}),
                ...(typeof raw.isAuthenticated === 'boolean'
                  ? { isAuthenticated: raw.isAuthenticated }
                  : {}),
                loading: false,
              },
            };
          });
        })
      : undefined;

    // Grok, Hermes, Antigravity, and OpenCode require a live provider catalog
    // check on load: their models depend on the local binary/auth state and
    // must actively probe (`force: true`) so dynamic models and auth status are resolved.
    // DeepSeek Harness deliberately stays off this list: `dsh` resolves its
    // provider routes and model ids from its own `~/.dsh` config, so the
    // daemon's catalog is a constant empty list and a forced probe would only
    // spend a round trip to re-learn that. Its picker is free text, like Kimi.
    fetchModels(shouldForceTransportModelsFetch(agentType));
    const onAuthRefresh = agentType
      ? (authedAgent: string) => {
          if (authedAgent === agentType) fetchModels(true);
        }
      : null;
    if (onAuthRefresh) providerAuthSuccessListeners.add(onAuthRefresh);
    return () => {
      if (onAuthRefresh) providerAuthSuccessListeners.delete(onAuthRefresh);
      unsub?.();
    };
  }, [ws, wsConnected, agentType, ccPreset, catalogIdentity, scope, fetchModels]);

  return {
    ...activeState,
    refresh: () => fetchModels(true),
  };
}

/**
 * On-demand dynamic model loader for a batch of transport agent types bound to
 * a single target WS/server scope (e.g. the department Advisory Council modal).
 * Writes responses straight into the canonical scoped cache so pickers and
 * model helpers read the exact same authoritative catalog.
 */
export function useTransportModelsForAgents(
  ws: WsClient | null | undefined,
  agentTypes: readonly string[],
  targetScope?: string | null,
): Readonly<Record<string, CachedTransportModelCatalog | null>> {
  const agentsKey = agentTypes.filter((a) => supportsDynamicTransportModels(a)).sort().join('\0');
  const scopeKey = targetScope?.trim() ?? '';
  const wsConnected = Boolean(ws && ws.connected !== false);
  const [catalogs, setCatalogs] = useState<Record<string, CachedTransportModelCatalog | null>>({});

  useEffect(() => {
    ensureAuthCleanup();
    if (!agentsKey) {
      setCatalogs({});
      return undefined;
    }
    const types = agentsKey.split('\0').filter(Boolean);
    const initial: Record<string, CachedTransportModelCatalog | null> = {};
    for (const agentType of types) {
      const { scope, catalogIdentity } = resolveTransportModelCatalogKey(ws, agentType, {
        targetScope: scopeKey || null,
      });
      initial[agentType] = readCachedTransportModels(catalogIdentity, agentType, scope);
    }
    setCatalogs(initial);

    if (!ws || !wsConnected) {
      return undefined;
    }

    const startCatalogGen = catalogCacheGeneration;
    const validSet = new Set(types);
    const latestRequestIds = new Map<string, string>();
    const dispatchForAgent = (agentType: string) => {
      latestRequestIds.delete(agentType);
      const force = shouldForceTransportModelsFetch(agentType);
      try {
        const requestId = dispatchTransportModelsRequest(ws, {
          agentType,
          ...(force ? { force: true } : {}),
        });
        if (requestId) {
          latestRequestIds.set(agentType, requestId);
        }
      } catch {
        // Ignore transient send errors; cached/fallback entries remain usable.
      }
    };

    const unsub = typeof ws.onMessage === 'function'
      ? ws.onMessage((msg) => {
          if (catalogCacheGeneration !== startCatalogGen) return;
          const raw = msg as unknown as Record<string, unknown>;
          if (raw.type === DAEMON_MSG.RECONNECTED) {
            for (const agentType of types) {
              dispatchForAgent(agentType);
            }
            return;
          }
          if (raw.type !== TRANSPORT_MSG.MODELS_RESPONSE) return;
          const replyAgent = typeof raw.agentType === 'string' ? raw.agentType : '';
          if (!validSet.has(replyAgent)) return;
          if (!matchesTransportModelsResponse(raw, {
            agentType: replyAgent,
            sessionName: '',
            ccPreset: '',
            latestRequestId: latestRequestIds.get(replyAgent) ?? null,
          })) {
            return;
          }
          if (typeof raw.error === 'string' && raw.error.length > 0) return;
          const catalog = normalizeCatalog({
            models: validTransportModels(raw.models),
            ...(typeof raw.defaultModel === 'string' ? { defaultModel: raw.defaultModel } : {}),
            ...(typeof raw.isAuthenticated === 'boolean' ? { isAuthenticated: raw.isAuthenticated } : {}),
          }, replyAgent);
          if (!catalog) return;
          const { scope, catalogIdentity } = resolveTransportModelCatalogKey(ws, replyAgent, {
            targetScope: scopeKey || null,
          });
          writeCachedTransportModels(catalogIdentity, replyAgent, catalog, scope);
          setCatalogs((prev) => ({ ...prev, [replyAgent]: { ...catalog, hasLiveCatalog: true } }));
        })
      : undefined;

    for (const agentType of types) {
      dispatchForAgent(agentType);
    }

    return () => {
      unsub?.();
    };
  }, [ws, wsConnected, agentsKey, scopeKey]);

  return catalogs;
}
