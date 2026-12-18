import { mergeProcessEnv } from '../../shared/hook-session-credential.js';
import {
  appendByokOcuWebSearchGuidance,
  isCodexCompatibleCcPreset,
  mergeCcPresetModelIds,
  sanitizeCcPresetHttpHeaders,
} from '../../shared/cc-presets.js';
import type { SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import * as ccPresets from './cc-presets.js';
import {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  ensureCodexPresetCatalogFileSync,
  resolveCodexAutoCompactTokenLimit,
  shouldGenerateCodexPresetCatalog,
} from './codex-preset-catalog.js';
import {
  buildSessionProxyOwnerToken,
  getPersistedSessionCodexProxyMeta,
  registerSessionCodexProxyRoute,
  restorePersistedSessionCodexProxyRoute,
  shouldUseCodexResponsesProxy,
  supportsSurvivingProcessProxy,
  unregisterSessionCodexProxyRoute,
  type CodexResponsesProxyUpstream,
} from './codex-responses-proxy.js';

export interface ResolvedProcessPresetLaunchState {
  env: Record<string, string>;
  resolvedModel?: string;
  contextWindow?: number;
  presetInitMessage?: string;
  availableCodexModels?: string[];
  codexContextWindow?: number;
  codexAutoCompactTokenLimit?: number;
  codexCatalogPath?: string;
  codexProxyUpstream?: CodexResponsesProxyUpstream;
}

export async function resolveProcessPresetLaunchState(opts: {
  agentType: string;
  ccPreset?: string | null;
  requestedModel?: string | null;
  ccSessionId?: string;
  previousCcSessionId?: string;
  syncContextWindow?: boolean;
}): Promise<ResolvedProcessPresetLaunchState> {
  const shouldSyncContextWindow = opts.syncContextWindow !== false;
  if (shouldSyncContextWindow && opts.previousCcSessionId && opts.previousCcSessionId !== opts.ccSessionId) {
    ccPresets.syncSessionContextWindow?.(opts.previousCcSessionId, undefined);
  }
  const explicitModel = opts.requestedModel?.trim() || undefined;
  const trimmedCcPreset = opts.ccPreset?.trim() || undefined;
  if (trimmedCcPreset && (opts.agentType === 'claude-code' || opts.agentType === 'codex')) {
    const preset = await ccPresets.getPreset(trimmedCcPreset);
    if (opts.agentType === 'codex' && preset && !isCodexCompatibleCcPreset(preset)) {
      throw new ccPresets.CodexUnsupportedPresetProtocolError(preset.name);
    }
    const resolvedModel = preset
      ? (typeof ccPresets.selectPresetModel === 'function'
          ? ccPresets.selectPresetModel(preset, explicitModel)
          : (explicitModel ?? ccPresets.getPresetEffectiveModel?.(preset)))
      : explicitModel;
    const env = resolvedModel
      ? await ccPresets.resolvePresetEnv(trimmedCcPreset, opts.ccSessionId, resolvedModel, { syncContextWindow: shouldSyncContextWindow })
      : await ccPresets.resolvePresetEnv(trimmedCcPreset, opts.ccSessionId, undefined, { syncContextWindow: shouldSyncContextWindow });
    const availableCodexModels = (opts.agentType === 'codex' && preset && typeof ccPresets.getPresetAvailableModelIds === 'function')
      ? ccPresets.getPresetAvailableModelIds(preset)
      : undefined;
    const codexCatalogModels = opts.agentType === 'codex'
      ? mergeCcPresetModelIds(resolvedModel, availableCodexModels)
      : [];
    const generateCatalog = opts.agentType === 'codex'
      && shouldGenerateCodexPresetCatalog({
        models: codexCatalogModels,
        contextWindow: preset?.contextWindow,
        codexToolMode: preset?.codexToolMode,
        codexSupportsSearchTool: preset?.codexSupportsSearchTool,
        env: mergeProcessEnv(process.env, env),
      });
    const codexContextWindow = opts.agentType === 'codex'
      ? (preset?.contextWindow ?? (generateCatalog ? CODEX_DEFAULT_CONTEXT_WINDOW : undefined))
      : undefined;
    const codexAutoCompactTokenLimit = codexContextWindow !== undefined
      ? resolveCodexAutoCompactTokenLimit(codexContextWindow)
      : undefined;
    const upstreamBaseUrl = opts.agentType === 'codex' ? (env['OPENAI_BASE_URL']?.trim() || undefined) : undefined;
    const upstreamApiKey = opts.agentType === 'codex' ? (env['OPENAI_API_KEY']?.trim() || undefined) : undefined;
    const httpHeaders = opts.agentType === 'codex' && preset ? sanitizeCcPresetHttpHeaders(preset.httpHeaders) : undefined;
    const codexProxyUpstream: CodexResponsesProxyUpstream | undefined = (
      opts.agentType === 'codex'
      && preset
      && upstreamBaseUrl
      && shouldUseCodexResponsesProxy({
        baseUrl: upstreamBaseUrl,
        wireApi: preset.wireApi,
        codexToolMode: preset.codexToolMode,
        codexSupportsSearchTool: preset.codexSupportsSearchTool,
      })
    )
      ? {
          baseUrl: upstreamBaseUrl,
          ...(upstreamApiKey ? { apiKey: upstreamApiKey } : {}),
          ...(httpHeaders ? { httpHeaders } : {}),
          allowClientAuthPassthrough: false,
        }
      : undefined;
    const codexCatalogPath = generateCatalog
      ? ensureCodexPresetCatalogFileSync({
          models: codexCatalogModels,
          ...(codexContextWindow !== undefined ? { contextWindow: codexContextWindow } : {}),
          ...(preset?.codexToolMode ? { codexToolMode: preset.codexToolMode } : {}),
          ...(preset?.codexSupportsSearchTool !== undefined
            ? { codexSupportsSearchTool: preset.codexSupportsSearchTool }
            : {}),
          defaultSupportsSearchTool: Boolean(codexProxyUpstream),
        })
      : undefined;
    const rawPresetInitMessage = preset && typeof ccPresets.getPresetInitMessage === 'function'
      ? ccPresets.getPresetInitMessage(preset)
      : undefined;
    const presetInitMessage = appendByokOcuWebSearchGuidance(rawPresetInitMessage);
    if (shouldSyncContextWindow) {
      ccPresets.syncSessionContextWindow?.(opts.ccSessionId, preset?.contextWindow);
    }
    return {
      env,
      resolvedModel,
      contextWindow: preset?.contextWindow,
      ...(presetInitMessage ? { presetInitMessage } : {}),
      ...(availableCodexModels?.length ? { availableCodexModels } : {}),
      ...(codexContextWindow !== undefined ? { codexContextWindow } : {}),
      ...(codexAutoCompactTokenLimit !== undefined ? { codexAutoCompactTokenLimit } : {}),
      ...(codexCatalogPath ? { codexCatalogPath } : {}),
      ...(codexProxyUpstream ? { codexProxyUpstream } : {}),
    };
  }
  if (shouldSyncContextWindow) {
    ccPresets.syncSessionContextWindow?.(opts.ccSessionId, undefined);
  }
  return {
    env: {},
    resolvedModel: (opts.agentType === 'claude-code' || opts.agentType === 'codex') ? explicitModel : undefined,
  };
}

export function buildProcessPresetLaunchOptions(
  agentType: string,
  launchPresetState: ResolvedProcessPresetLaunchState,
): {
  codexModel?: string;
  codexContextWindow?: number;
  codexAutoCompactTokenLimit?: number;
  codexCatalogPath?: string;
  requestedModel?: string;
} {
  return {
    ...(agentType === 'codex' && launchPresetState.resolvedModel ? { codexModel: launchPresetState.resolvedModel } : {}),
    ...(agentType === 'codex' && launchPresetState.codexContextWindow ? {
      codexContextWindow: launchPresetState.codexContextWindow,
      ...(launchPresetState.codexAutoCompactTokenLimit ? { codexAutoCompactTokenLimit: launchPresetState.codexAutoCompactTokenLimit } : {}),
    } : {}),
    ...(agentType === 'codex' && launchPresetState.codexCatalogPath ? { codexCatalogPath: launchPresetState.codexCatalogPath } : {}),
    ...(agentType === 'claude-code' && launchPresetState.resolvedModel ? { requestedModel: launchPresetState.resolvedModel } : {}),
  };
}

export async function bindProcessSessionCodexProxy(params: {
  sessionName: string;
  agentType: string;
  launchPresetState: ResolvedProcessPresetLaunchState;
  env: Record<string, string>;
  ownerToken?: string;
  previousOwnerToken?: string;
  useRustPty?: boolean;
  backend?: string;
  persistForProcessRestart?: boolean;
  ccPreset?: string | null;
  ccSessionId?: string;
}): Promise<{ registeredOwnerToken?: string }> {
  const shouldPersist = params.persistForProcessRestart
    ?? supportsSurvivingProcessProxy({ useRustPty: params.useRustPty, backend: params.backend });
  if (params.agentType === 'codex' && params.launchPresetState.codexProxyUpstream) {
    const registeredProxy = await registerSessionCodexProxyRoute(
      params.sessionName,
      params.launchPresetState.codexProxyUpstream,
      {
        ...(params.ownerToken !== undefined ? { ownerToken: params.ownerToken } : {}),
        ...(shouldPersist ? { persistForProcessRestart: true } : {}),
        ...(params.ccPreset ? { ccPreset: params.ccPreset } : {}),
        ...(params.launchPresetState.resolvedModel ? { requestedModel: params.launchPresetState.resolvedModel } : {}),
        ...(params.ccSessionId ? { ccSessionId: params.ccSessionId } : {}),
      },
    );
    params.env['OPENAI_BASE_URL'] = registeredProxy.proxyBaseUrl;
    if (params.env['CODEX_BASE_URL']) {
      params.env['CODEX_BASE_URL'] = registeredProxy.proxyBaseUrl;
    }
    return { registeredOwnerToken: params.ownerToken };
  }
  unregisterSessionCodexProxyRoute(params.sessionName, {
    expectedOwnerToken: params.previousOwnerToken ?? params.ownerToken,
    requireExactOwnerMatch: true,
  });
  return {};
}

export async function restoreSurvivingCodexProxyRouteIfNeeded(record: SessionRecord): Promise<boolean> {
  if (record.agentType !== 'codex' || record.state === 'stopped') return false;
  const persistedMeta = getPersistedSessionCodexProxyMeta(record.name);
  if (!persistedMeta) return false;
  const expectedOwnerToken = buildSessionProxyOwnerToken(record);
  if (persistedMeta.ownerToken !== expectedOwnerToken) return false;
  const expectedRouteId = persistedMeta.routeId;
  const effectiveCcPreset = record.ccPreset ?? persistedMeta.ccPreset;
  if (!effectiveCcPreset) return false;
  try {
    const launchPresetState = await resolveProcessPresetLaunchState({
      agentType: 'codex',
      ccPreset: effectiveCcPreset,
      requestedModel: persistedMeta.requestedModel ?? record.requestedModel,
      ccSessionId: persistedMeta.ccSessionId ?? record.ccSessionId,
      syncContextWindow: false,
    });
    if (!launchPresetState.codexProxyUpstream) {
      unregisterSessionCodexProxyRoute(record.name, {
        expectedOwnerToken,
        expectedRouteId,
        requireExactOwnerMatch: true,
      });
      return false;
    }
    const restored = await restorePersistedSessionCodexProxyRoute({
      sessionName: record.name,
      upstream: launchPresetState.codexProxyUpstream,
      expectedOwnerToken,
      expectedRouteId,
    });
    return Boolean(restored);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), session: record.name }, 'Failed to restore surviving Codex proxy route');
    return false;
  }
}
