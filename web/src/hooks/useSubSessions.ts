/**
 * useSubSessions — loads sub-session list from PG, handles create/close,
 * and triggers daemon rebuild on connect.
 */
import {
  isSessionSwitchSupersededBySync,
  looselyEqual,
  replaceAtIfChanged,
  type SessionSwitchBaseline,
} from '../session-state-updates.js';
import type { AppliedSessionRestartState } from '@shared/session-restart-contract.js';
import { useState, useEffect, useCallback, useRef, useMemo } from 'preact/hooks';
import i18next from 'i18next';
import {
  listSubSessions,
  createSubSession as apiCreate,
  patchSubSession,
  type SubSessionData,
} from '../api.js';
import {
  fetchExternalRelaySubSessions,
  normalizeRelayOrigin,
  relayApiFetch,
} from '../multi-relay.js';
import type { WsClient } from '../ws-client.js';
import { isRunningTimelineEvent } from '../timeline-running.js';
import { isOlderActivityGeneration, isWorkingSessionState, type ActivityGenerationLike } from '@shared/session-activity-types.js';
import { mergeTransportConfigPreservingSupervision, normalizeTransportConfigVersion, resolveVersionedTransportConfig } from '@shared/supervision-config.js';
import {
  buildTransportQueueEventPatch,
  buildTransportPendingSyncPatch,
  extractTransportPendingVersion,
  nextTransportQueueVersion,
  removeTransportPendingEntryForUserMessage,
} from '../transport-queue.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, getSessionRuntimeType, isTransportSessionAgentType } from '@shared/agent-types.js';
import { getAutoSessionLabelPrefix } from '../agent-display.js';
import { EXECUTION_CLONE_KIND } from '@shared/execution-clone.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE } from '@shared/cc-presets.js';
import {
  parseSupervisionHeartbeatSnapshot,
  type SupervisionHeartbeatSnapshot,
} from '@shared/supervision-heartbeat.js';
import { TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE, type QueueEvent } from '@shared/transport-queue-types.js';
import { isValidTransportQueueWireEvent } from '@shared/transport-queue-wire.js';
import { isActiveTurnFinishedError, resolveTimelineSessionStatePatch } from '../session-live-status.js';
import { SUBSESSION_CREATED_BATCH_MSG } from '@shared/scale-limits.js';
import { SESSION_CONTROL_RPC_MSG } from '@shared/session-mcp-control.js';
import { SUBSESSION_PIN_WIRE_MSG, isSubSessionPinned, patchTransportConfigPinned } from '@shared/subsession-pin.js';
import { applySubSessionPinWireUpdate, createIncognitoPinAckWaiter, persistSubSessionPinChange, resolveIncognitoPinAck, rollbackSubSessionPinOnly, type IncognitoPinAckWaiterMap, type PersistSubSessionPinResult, type SubSessionPinWireUpdate } from '../subsession-pin-sync.js';
import { SESSION_INCOGNITO_UNSUPPORTED } from '@shared/session-incognito-types.js';
import { forgetIncognitoTimelineSessions, registerIncognitoTimelineSession } from './useTimeline.js';

export interface SubSession extends SubSessionData {
  sessionName: string;
  /** runtime state from daemon */
  state: 'queued' | 'running' | 'idle' | 'stopped' | 'stopping' | 'error' | 'starting' | 'unknown';
  /** Local proof that a stale-turn acknowledgement observed the provider idle. */
  authoritativeIdleAt?: number;
  transportPendingMessages?: string[] | null;
  transportPendingMessageEntries?: import('../transport-queue.js').TransportPendingMessageEntry[] | null;
  queueEpoch?: string | null;
  queueAuthorityId?: string | null;
  failedMessageEntries?: import('../transport-queue.js').TransportPendingMessageEntry[] | null;
  transportPendingSettledMessageIds?: string[] | null;
  /** Newest pending-queue version applied. Drops stale snapshots. */
  transportPendingMessageVersion?: number | null;
  supervisionHeartbeat?: SupervisionHeartbeatSnapshot | null;
  activityGeneration?: ActivityGenerationLike;
}

/**
 * True when a sub-session record is an ephemeral execution clone — identified by
 * its projected `executionCloneKind` discriminant (the canonical
 * {@link EXECUTION_CLONE_KIND} value) or, defensively, by carrying a
 * `parentRunId`. Execution clones must never render as flat top-level peers;
 * they are grouped under their parent run. See {@link SessionTree}.
 */
export function isExecutionCloneSubSession(
  sub: Pick<SubSessionData, 'executionCloneKind' | 'parentRunId'>,
): boolean {
  return sub.executionCloneKind === EXECUTION_CLONE_KIND || typeof sub.parentRunId === 'string';
}

function isCodexFamily(agentType: string | null | undefined): boolean {
  return agentType === 'codex' || agentType === 'codex-sdk';
}

function isQuotaPreservingSubSessionType(agentType: string | null | undefined): boolean {
  return isCodexFamily(agentType) || agentType === 'claude-code-sdk' || agentType === CLAUDE_CODE_CLI_SDK_AGENT_TYPE || agentType === AGY_SDK_PROVIDER_ID;
}

function toSessionName(id: string): string {
  return `deck_sub_${id}`;
}

export function mergeLoadedSubSession(s: SubSessionData, existing?: SubSession): SubSession {
  const base: SubSession = {
    ...s,
    runtimeType: s.runtimeType ?? getSessionRuntimeType(s.type),
    sessionName: toSessionName(s.id),
    state: 'unknown' as const,
  };
  if (!existing) return base;
  const preserveCodexDisplay = isQuotaPreservingSubSessionType(base.type);
  const existingCfgVer = normalizeTransportConfigVersion(existing.transportConfigVersion);
  const incomingCfgVer = normalizeTransportConfigVersion(s.transportConfigVersion);
  const keepNewerConfig = existingCfgVer !== undefined && (incomingCfgVer === undefined || incomingCfgVer < existingCfgVer);
  return {
    ...base,
    ...(keepNewerConfig ? { transportConfig: existing.transportConfig ?? null, transportConfigVersion: existingCfgVer } : {}),
    state: existing.state !== 'unknown' ? existing.state : base.state,
    ...(existing.activityGeneration !== undefined ? { activityGeneration: existing.activityGeneration } : {}),
    ...(existing.authoritativeIdleAt !== undefined ? { authoritativeIdleAt: existing.authoritativeIdleAt } : {}),
    transportPendingMessages: existing.transportPendingMessages ?? base.transportPendingMessages,
    transportPendingMessageEntries: existing.transportPendingMessageEntries ?? base.transportPendingMessageEntries,
    queueEpoch: existing.queueEpoch ?? base.queueEpoch,
    queueAuthorityId: existing.queueAuthorityId ?? base.queueAuthorityId,
    failedMessageEntries: existing.failedMessageEntries ?? base.failedMessageEntries,
    transportPendingSettledMessageIds: existing.transportPendingSettledMessageIds ?? base.transportPendingSettledMessageIds,
    transportPendingMessageVersion: existing.transportPendingMessageVersion ?? base.transportPendingMessageVersion,
    supervisionHeartbeat: existing.supervisionHeartbeat !== undefined
      ? existing.supervisionHeartbeat
      : base.supervisionHeartbeat,
    ...(preserveCodexDisplay ? {
      codexAvailableModels: base.codexAvailableModels ?? existing.codexAvailableModels ?? null,
      requestedModel: base.requestedModel ?? existing.requestedModel ?? null,
      activeModel: base.activeModel ?? existing.activeModel ?? null,
      modelDisplay: base.modelDisplay ?? existing.modelDisplay ?? null,
      planLabel: base.planLabel ?? existing.planLabel ?? null,
      quotaLabel: base.quotaLabel ?? existing.quotaLabel ?? null,
      quotaUsageLabel: base.quotaUsageLabel ?? existing.quotaUsageLabel ?? null,
      quotaMeta: base.quotaMeta ?? existing.quotaMeta ?? null,
    } : {}),
  };
}

export function buildSubSessionRebuildInputs(
  subSessions: readonly SubSession[],
): Parameters<WsClient['subSessionRebuildAll']>[0] {
  return subSessions.filter((s) => !s.incognito).map((s) => ({
    id: s.id,
    type: s.type,
    runtimeType: s.runtimeType,
    providerId: s.providerId,
    providerSessionId: s.providerSessionId,
    shellBin: s.shellBin,
    cwd: s.cwd,
    ccSessionId: s.ccSessionId,
    geminiSessionId: s.geminiSessionId,
    parentSession: s.parentSession,
    label: s.label,
    ccPresetId: s.ccPresetId,
    requestedModel: s.requestedModel,
    activeModel: s.activeModel,
    effort: s.effort,
    transportConfig: s.transportConfig,
    ...(typeof s.transportConfigVersion === 'number' && Number.isFinite(s.transportConfigVersion)
      ? { transportConfigVersion: s.transportConfigVersion }
      : {}),
  }));
}

function mergeWireSubSessionTransportConfig(
  existing: Pick<SubSession, 'transportConfig' | 'transportConfigVersion'> | undefined,
  incoming: { transportConfig?: Record<string, unknown> | null; transportConfigVersion?: unknown; configVersion?: unknown },
): { transportConfig?: Record<string, unknown> | null; transportConfigVersion?: number } {
  const existingVersion = normalizeTransportConfigVersion(existing?.transportConfigVersion);
  const incomingVersion = normalizeTransportConfigVersion(incoming.transportConfigVersion ?? incoming.configVersion);
  if (existingVersion !== undefined) {
    const resolved = resolveVersionedTransportConfig({
      existingConfig: existing?.transportConfig ?? undefined,
      existingVersion,
      hasIncomingConfig: incoming.transportConfig !== undefined,
      incomingConfig: incoming.transportConfig,
      incomingVersion,
    });
    return {
      transportConfig: resolved.transportConfig ?? null,
      ...(resolved.transportConfigVersion !== undefined ? { transportConfigVersion: resolved.transportConfigVersion } : {}),
    };
  }
  return {
    ...(incoming.transportConfig !== undefined
      ? { transportConfig: mergeTransportConfigPreservingSupervision(incoming.transportConfig, existing?.transportConfig) }
      : {}),
    ...(incomingVersion !== undefined ? { transportConfigVersion: incomingVersion } : {}),
  };
}

function mergeIncognitoSubSessions(
  primary: readonly SubSession[],
  fallback: readonly SubSession[],
): SubSession[] {
  const byId = new Map<string, SubSession>();
  for (const s of fallback) {
    if (s.incognito) byId.set(s.id, s);
  }
  for (const s of primary) {
    if (s.incognito) byId.set(s.id, s);
  }
  return [...byId.values()];
}

export function useSubSessions(
  serverId: string | null,
  ws: WsClient | null,
  connected: boolean,
  activeSession?: string | null,
  disableHttpLoad = false,
  onCreateError?: (message: string) => void,
  externalRelayOrigin: string | null = null,
  onSubSessionPinUpdated?: (update: SubSessionPinWireUpdate) => void,
) {
  const normalizedRelayOrigin = externalRelayOrigin ? normalizeRelayOrigin(externalRelayOrigin) : null;
  const cacheScopeKeyFor = useCallback((sid: string, relayOrigin: string | null = normalizedRelayOrigin): string => (
    relayOrigin ? `relay:${relayOrigin}\0${sid}` : sid
  ), [normalizedRelayOrigin]);
  const [subSessions, setSubSessionsRaw] = useState<SubSession[]>([]);
  const [loadedServerId, setLoadedServerId] = useState<string | null>(null);
  const [loadedRelayOrigin, setLoadedRelayOrigin] = useState<string | null>(null);
  const [authoritativeHttpScope, setAuthoritativeHttpScope] = useState<{ serverId: string; relayOrigin: string | null; epoch: number } | null>(null);
  const [hydratedSharedScope, setHydratedSharedScope] = useState<{ serverId: string; epoch: number } | null>(null);
  const loadedServerIdRef = useRef<string | null>(loadedServerId);
  loadedServerIdRef.current = loadedServerId;
  const loadedRelayOriginRef = useRef<string | null>(loadedRelayOrigin);
  loadedRelayOriginRef.current = loadedRelayOrigin;
  const rebuiltRef = useRef(false);
  const serverIdRef = useRef<string | null>(serverId);
  serverIdRef.current = serverId;
  const relayOriginRef = useRef<string | null>(normalizedRelayOrigin);
  relayOriginRef.current = normalizedRelayOrigin;
  const connectedRef = useRef<boolean>(connected);
  connectedRef.current = connected;
  const cachedByServerRef = useRef<Map<string, SubSession[]>>(new Map());
  const incognitoByServerRef = useRef<Map<string, SubSession[]>>(new Map());
  const latestActivityGenerationByIdRef = useRef<Map<string, ActivityGenerationLike>>(new Map());
  const recordActivityGeneration = useCallback((id: string, nextGen: ActivityGenerationLike | undefined) => {
    if (nextGen === undefined) return;
    const prevGen = latestActivityGenerationByIdRef.current.get(id);
    if (prevGen === undefined || !isOlderActivityGeneration(nextGen, prevGen)) {
      latestActivityGenerationByIdRef.current.set(id, nextGen);
    }
  }, []);
  const getKnownActivityGeneration = useCallback((id: string, recordGen: ActivityGenerationLike | undefined) => {
    const refGen = latestActivityGenerationByIdRef.current.get(id);
    if (refGen === undefined) return recordGen;
    if (recordGen === undefined) return refGen;
    return isOlderActivityGeneration(recordGen, refGen) ? refGen : recordGen;
  }, []);
  const applySubSessionCandidate = useCallback((
    prev: SubSession[],
    idx: number,
    candidateWithoutGen: SubSession,
    incomingGen: ActivityGenerationLike | undefined,
  ): SubSession[] => {
    const existing = prev[idx]!;
    recordActivityGeneration(existing.id, incomingGen);
    if (looselyEqual(existing, candidateWithoutGen)) return prev;
    const next = prev.slice();
    next[idx] = incomingGen !== undefined
      ? { ...candidateWithoutGen, activityGeneration: incomingGen }
      : candidateWithoutGen;
    return next;
  }, [recordActivityGeneration]);
  const hydratedSharedRef = useRef<{ serverId: string; items: SubSession[] } | null>(null);
  const rawSubSessionsSnapshotRef = useRef<SubSession[]>(subSessions);
  rawSubSessionsSnapshotRef.current = subSessions;
  const disableHttpLoadRef = useRef(disableHttpLoad);
  disableHttpLoadRef.current = disableHttpLoad;
  const onCreateErrorRef = useRef(onCreateError);
  onCreateErrorRef.current = onCreateError;
  const onSubSessionPinUpdatedRef = useRef(onSubSessionPinUpdated);
  onSubSessionPinUpdatedRef.current = onSubSessionPinUpdated;
  const pinOpSeqRef = useRef<Map<string, number>>(new Map());
  const pendingIncognitoPinAcksRef = useRef<IncognitoPinAckWaiterMap>(new Map());
  const prevDisableHttpLoadRef = useRef(disableHttpLoad);
  const prevScopeInputsRef = useRef<{ serverId: string | null; relayOrigin: string | null; connected: boolean; disableHttpLoad: boolean }>({
    serverId,
    relayOrigin: normalizedRelayOrigin,
    connected,
    disableHttpLoad,
  });
  const scopeEpochRef = useRef(0);
  if (
    prevScopeInputsRef.current.serverId !== serverId
    || prevScopeInputsRef.current.relayOrigin !== normalizedRelayOrigin
    || prevScopeInputsRef.current.connected !== connected
    || prevScopeInputsRef.current.disableHttpLoad !== disableHttpLoad
  ) {
    scopeEpochRef.current += 1;
    prevScopeInputsRef.current = { serverId, relayOrigin: normalizedRelayOrigin, connected, disableHttpLoad };
    if (!disableHttpLoad) {
      hydratedSharedRef.current = null;
    }
  }
  const currentScopeEpoch = scopeEpochRef.current;
  const authoritativeHttpLoaded = Boolean(serverId)
    && connected
    && !disableHttpLoad
    && authoritativeHttpScope?.serverId === serverId
    && authoritativeHttpScope?.relayOrigin === normalizedRelayOrigin
    && authoritativeHttpScope?.epoch === currentScopeEpoch;
  const authoritativeSharedLoaded = Boolean(serverId)
    && disableHttpLoad
    && (hydratedSharedRef.current?.serverId === serverId
      || (hydratedSharedScope?.serverId === serverId && hydratedSharedScope?.epoch === currentScopeEpoch));
  const authoritativeLoadedServerId = authoritativeHttpLoaded
    ? serverId
    : authoritativeSharedLoaded
      ? serverId
      : null;
  const pendingIncognitoCreateIdsByServerRef = useRef<Map<string, Set<string>>>(new Map());
  const prevServerIdForEffectRef = useRef<string | null>(serverId);
  const prevRelayOriginForEffectRef = useRef<string | null>(normalizedRelayOrigin);
  const getPendingIncognitoSet = useCallback((targetServerId: string | null | undefined): Set<string> | null => {
    if (!targetServerId) return null;
    let set = pendingIncognitoCreateIdsByServerRef.current.get(targetServerId);
    if (!set) {
      set = new Set<string>();
      pendingIncognitoCreateIdsByServerRef.current.set(targetServerId, set);
    }
    return set;
  }, []);
  const syncIncognitoStore = useCallback((targetServerId: string | null | undefined, list: readonly SubSession[], relayOrigin: string | null = relayOriginRef.current) => {
    if (!targetServerId) return;
    const key = cacheScopeKeyFor(targetServerId, relayOrigin);
    const incognitoOnly = list.filter((s) => s.incognito === true);
    if (incognitoOnly.length > 0) incognitoByServerRef.current.set(key, incognitoOnly);
    else incognitoByServerRef.current.delete(key);
  }, [cacheScopeKeyFor]);
  const setSubSessions = useCallback((
    updater: SubSession[] | ((prev: SubSession[]) => SubSession[]),
    explicitServerId?: string | null,
    markCacheAuthoritative = false,
  ) => {
    const targetServerId = explicitServerId === undefined ? serverIdRef.current : explicitServerId;
    if (!targetServerId) {
      if (explicitServerId === undefined) {
        setSubSessionsRaw(updater);
      }
      return;
    }
    const targetKey = cacheScopeKeyFor(targetServerId, relayOriginRef.current);
    if (explicitServerId !== undefined && serverIdRef.current !== targetServerId) {
      if (!disableHttpLoadRef.current) {
        const cached = cachedByServerRef.current.get(targetKey);
        if (cached) {
          const next = typeof updater === 'function' ? updater(cached) : updater;
          syncIncognitoStore(targetServerId, next);
          cachedByServerRef.current.set(targetKey, next);
        }
      }
      return;
    }
    setSubSessionsRaw((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (serverIdRef.current === targetServerId) {
        rawSubSessionsSnapshotRef.current = next;
        if (disableHttpLoadRef.current) {
          if (hydratedSharedRef.current?.serverId === targetServerId) {
            hydratedSharedRef.current = { serverId: targetServerId, items: next };
          }
        } else {
          syncIncognitoStore(targetServerId, next);
          if (markCacheAuthoritative || loadedServerIdRef.current === targetServerId) {
            cachedByServerRef.current.set(targetKey, next);
          }
        }
      }
      return next;
    });
  }, [syncIncognitoStore, cacheScopeKeyFor]);
  // Load from PG — retries indefinitely with backoff until successful.
  // Re-triggers when serverId changes or the WS performs a real reconnect.
  const loadGenRef = useRef(0);
  const loadedGenRef = useRef(0);
  useEffect(() => {
    const serverChanged = prevServerIdForEffectRef.current !== serverId
      || prevRelayOriginForEffectRef.current !== normalizedRelayOrigin;
    prevServerIdForEffectRef.current = serverId;
    prevRelayOriginForEffectRef.current = normalizedRelayOrigin;
    const sharedModeEntered = !prevDisableHttpLoadRef.current && disableHttpLoad;
    prevDisableHttpLoadRef.current = disableHttpLoad;
    if (!disableHttpLoad) {
      hydratedSharedRef.current = null;
      setHydratedSharedScope(null);
    }
    if (!serverId) {
      loadGenRef.current += 1;
      loadedServerIdRef.current = null;
      loadedRelayOriginRef.current = null;
      latestActivityGenerationByIdRef.current.clear();
      setSubSessionsRaw([]);
      setLoadedServerId(null);
      setLoadedRelayOrigin(null);
      setAuthoritativeHttpScope(null);
      setHydratedSharedScope(null);
      return;
    }
    if (disableHttpLoad) {
      loadGenRef.current += 1;
      setAuthoritativeHttpScope(null);
      if (serverChanged) {
        latestActivityGenerationByIdRef.current.clear();
      }
      const shared = hydratedSharedRef.current?.serverId === serverId
        ? hydratedSharedRef.current.items
        : null;
      if (serverChanged || sharedModeEntered) {
        if (shared) {
          setSubSessionsRaw((prev) => {
            const alreadyHydrated = prev.length === shared.length
              && prev.every((item, idx) => item.serverId === serverId && item.id === shared[idx]?.id);
            return alreadyHydrated ? prev : shared;
          });
        } else {
          setSubSessionsRaw([]);
        }
      }
      const gen = ++loadGenRef.current;
      loadedGenRef.current = gen;
      loadedServerIdRef.current = serverId;
      loadedRelayOriginRef.current = normalizedRelayOrigin;
      setLoadedServerId(serverId);
      setLoadedRelayOrigin(normalizedRelayOrigin);
      if (shared) {
        setHydratedSharedScope({ serverId, epoch: currentScopeEpoch });
      }
      rebuiltRef.current = false;
      return;
    }
    const effectScopeKey = cacheScopeKeyFor(serverId, normalizedRelayOrigin);
    const savedIncognito = incognitoByServerRef.current.get(effectScopeKey) ?? [];
    if (serverChanged) {
      latestActivityGenerationByIdRef.current.clear();
      setAuthoritativeHttpScope(null);
      const cached = cachedByServerRef.current.get(effectScopeKey);
      if (cached) {
        const nonIncognito = cached.filter((s) => !s.incognito);
        const mergedIncognito = mergeIncognitoSubSessions(savedIncognito, cached);
        const seeded = mergedIncognito.length > 0 ? [...nonIncognito, ...mergedIncognito] : [...nonIncognito];
        loadedServerIdRef.current = serverId;
        loadedRelayOriginRef.current = normalizedRelayOrigin;
        setSubSessionsRaw(seeded);
        setLoadedServerId(serverId);
        setLoadedRelayOrigin(normalizedRelayOrigin);
      } else {
        // Seed preserved in-memory incognito sub-sessions for this server immediately
        // without clearing or touching other servers' incognito entries.
        setSubSessionsRaw(savedIncognito);
        loadedServerIdRef.current = null;
        loadedRelayOriginRef.current = null;
        setLoadedServerId(null);
        setLoadedRelayOrigin(null);
      }
    }
    if (!connected) {
      loadGenRef.current += 1;
      setAuthoritativeHttpScope(null);
      rebuiltRef.current = false;
      return;
    }
    setAuthoritativeHttpScope(null);
    rebuiltRef.current = false;
    const effectServerId = serverId;
    const effectRelayOrigin = normalizedRelayOrigin;
    const effectScopeEpoch = currentScopeEpoch;
    const gen = ++loadGenRef.current;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function load() {
      if (
        gen !== loadGenRef.current
        || serverIdRef.current !== effectServerId
        || relayOriginRef.current !== effectRelayOrigin
        || !connectedRef.current
        || disableHttpLoadRef.current
      ) return; // stale
      const loader = effectRelayOrigin
        ? fetchExternalRelaySubSessions(effectRelayOrigin, effectServerId)
        : listSubSessions(effectServerId);
      loader
        .then((list) => {
          if (
            gen !== loadGenRef.current
            || serverIdRef.current !== effectServerId
            || relayOriginRef.current !== effectRelayOrigin
            || !connectedRef.current
            || disableHttpLoadRef.current
          ) return;
          console.warn(`[sub-sessions] loaded ${list.length} for server ${effectServerId}`);
          loadedGenRef.current = gen;
          setSubSessions((prev) => {
            const previousById = new Map(prev.map((existing) => [existing.id, existing] as const));
            const loaded = list.map((s) => mergeLoadedSubSession(s, previousById.get(s.id)));
            const loadedIds = new Set(loaded.map((s) => s.id));
            const preservedIncognito = mergeIncognitoSubSessions(
              prev,
              incognitoByServerRef.current.get(effectScopeKey) ?? [],
            ).filter((s) => !loadedIds.has(s.id));
            const nextList = preservedIncognito.length > 0 ? [...loaded, ...preservedIncognito] : loaded;
            const retainedIds = new Set(nextList.map((s) => s.id));
            for (const id of latestActivityGenerationByIdRef.current.keys()) {
              if (!retainedIds.has(id)) latestActivityGenerationByIdRef.current.delete(id);
            }
            return nextList;
          }, effectServerId, true);
          loadedServerIdRef.current = effectServerId;
          loadedRelayOriginRef.current = effectRelayOrigin;
          setLoadedServerId(effectServerId);
          setLoadedRelayOrigin(effectRelayOrigin);
          setAuthoritativeHttpScope({ serverId: effectServerId, relayOrigin: effectRelayOrigin, epoch: effectScopeEpoch });
        })
        .catch((err) => {
          if (
            gen !== loadGenRef.current
            || serverIdRef.current !== effectServerId
            || relayOriginRef.current !== effectRelayOrigin
            || !connectedRef.current
            || disableHttpLoadRef.current
          ) return;
          attempt++;
          // Backoff: 1s, 2s, 3s, then cap at 5s
          const delay = Math.min(attempt * 1000, 5000);
          console.warn(`[sub-sessions] load failed (attempt ${attempt}, retry in ${delay}ms):`, err);
          timer = setTimeout(load, delay);
        });
    }
    load();

    return () => {
      loadGenRef.current += 1;
      if (timer) clearTimeout(timer);
    };
  }, [serverId, normalizedRelayOrigin, connected, disableHttpLoad, currentScopeEpoch, cacheScopeKeyFor]);

  const hydrateShared = useCallback((serverIdForShare: string, list: Array<{
    subSessionId: string;
    title: string;
    type: string;
    parentSessionName: string | null;
    state?: string;
    supervisionMode?: SubSessionData['supervisionMode'];
  }>) => {
    const now = Date.now();
    const previousById = new Map<string, SubSession>();
    for (const existing of rawSubSessionsSnapshotRef.current) {
      if (existing.serverId === serverIdForShare) {
        previousById.set(existing.id, existing);
      }
    }
    const items = list.map((item) => {
      const merged = mergeLoadedSubSession({
        id: item.subSessionId,
        serverId: serverIdForShare,
        type: item.type,
        runtimeType: getSessionRuntimeType(item.type),
        providerId: getSessionRuntimeType(item.type) === 'transport' ? item.type : null,
        providerSessionId: null,
        shellBin: null,
        cwd: null,
        label: item.title,
        closedAt: null,
        createdAt: now,
        updatedAt: now,
        ccSessionId: null,
        geminiSessionId: null,
        parentSession: item.parentSessionName,
        description: null,
        ccPresetId: null,
        supervisionMode: item.supervisionMode ?? null,
      }, previousById.get(item.subSessionId));
      if (merged.state === 'unknown' && item.state) {
        return { ...merged, state: item.state as SubSession['state'] };
      }
      return merged;
    });
    hydratedSharedRef.current = { serverId: serverIdForShare, items };
    setSubSessionsRaw(items);
    loadedServerIdRef.current = serverIdForShare;
    setLoadedServerId(serverIdForShare);
    setHydratedSharedScope({ serverId: serverIdForShare, epoch: scopeEpochRef.current });
  }, []);

  // Rebuild all when daemon connects (once per connection)
  useEffect(() => {
    if (disableHttpLoad) return;
    if (!connected || !ws || subSessions.length === 0 || rebuiltRef.current) return;
    if (loadedServerId !== serverId) return;
    if (loadedGenRef.current !== loadGenRef.current) return;
    rebuiltRef.current = true;
    // An effect that throws takes the rest of the flush with it, and the
    // effects that open transport chat subscriptions for these same
    // sub-sessions run right after this one. A rebuild that fails to send is a
    // degraded daemon-side view; letting it cancel those subscriptions is a
    // dead chat stream. Never trade the second for the first.
    try {
      ws.subSessionRebuildAll(buildSubSessionRebuildInputs(subSessions));
    } catch (err) {
      console.warn('[sub-sessions] rebuild_all send failed', err);
    }
  }, [connected, ws, subSessions, disableHttpLoad, loadedServerId, serverId]);

  // Reset rebuild flag when disconnected
  useEffect(() => {
    if (!connected) rebuiltRef.current = false;
  }, [connected]);

  // Listen for session state changes to update sub-session state
  useEffect(() => {
    if (!ws || !serverId) return;
    const effectServerId = serverId;
    return ws.onMessage((msg) => {
      if (serverIdRef.current !== effectServerId) return;
      if (ws.targetsServer && !ws.targetsServer(effectServerId)) return;
      const applyStructuredQueueEvent = (queueEvent: QueueEvent) => {
        const subSessionName = queueEvent.sessionName;
        if (!subSessionName || !subSessionName.startsWith('deck_sub_')) return false;
        setSubSessions((prev) => {
          const idx = prev.findIndex((s) => s.sessionName === subSessionName);
          if (idx === -1) return prev;
          const existing = prev[idx];
          const queueGeneration = 'activityGeneration' in queueEvent ? queueEvent.activityGeneration : undefined;
          if (isOlderActivityGeneration(queueGeneration, getKnownActivityGeneration(existing.id, existing.activityGeneration))) return prev;
          const transportPendingPatch = buildTransportQueueEventPatch(existing, queueEvent, subSessionName);
          if (Object.keys(transportPendingPatch).length === 0) {
            recordActivityGeneration(existing.id, queueGeneration as ActivityGenerationLike | undefined);
            return prev;
          }
          const candidate: SubSession = {
            ...existing,
            ...(queueEvent.type === TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE
              && existing.state === 'queued'
              && (transportPendingPatch.transportPendingMessageEntries?.length ?? existing.transportPendingMessageEntries?.length ?? 0) === 0
              ? { state: 'running' as const }
              : {}),
            ...transportPendingPatch,
          };
          return applySubSessionCandidate(prev, idx, candidate, queueGeneration as ActivityGenerationLike | undefined);
        });
        return true;
      };

      if (isValidTransportQueueWireEvent(msg) && applyStructuredQueueEvent(msg)) return;

      // A stale append/stop acknowledgement is itself authoritative: the
      // daemon has already observed that no turn is active. Reconcile the
      // sub-session immediately instead of waiting for a session.state frame
      // that may have been coalesced while this window was hidden/reconnecting.
      if (msg.type === 'command.ack'
        && msg.status === 'error'
        && isActiveTurnFinishedError(msg.error)
        && typeof msg.session === 'string'
        && msg.session.startsWith('deck_sub_')) {
        const id = msg.session.slice('deck_sub_'.length);
        setSubSessions((prev) => prev.map((s) => s.id === id
          ? { ...s, state: 'idle', authoritativeIdleAt: Date.now() }
          : s));
        return;
      }

      let sessionName: string | undefined;
      let state: string | undefined;

      // Sub-session created or synced by daemon (single or batched rebuild replay)
      if (msg.type === 'subsession.created' || msg.type === SUBSESSION_CREATED_BATCH_MSG) {
        const items: any[] = msg.type === SUBSESSION_CREATED_BATCH_MSG ? (Array.isArray((msg as any).items) ? (msg as any).items : []) : [msg];
        const validItems = items.filter((m) => m && m.id);
        if (validItems.length > 0) {
          setSubSessions((prev) => {
            // Avoid building an O(N) Map on single-item updates (e.g. legacy 1-by-1 stream).
            const indexById = validItems.length > 1 ? new Map<string, number>() : null;
            if (indexById) {
              for (let i = 0; i < prev.length; i += 1) indexById.set(prev[i].id, i);
            }
            let next = prev;
            let cloned = false;
            const now = Date.now();
            const ensureClone = () => {
              if (!cloned) {
                next = [...prev];
                cloned = true;
              }
            };
            for (const m of validItems) {
              const currentServerId = serverIdRef.current;
              const sessionNameForCreate = m.sessionName || `deck_sub_${m.id}`;
              const isIncog = m.incognito === true;
              if (isIncog) {
                getPendingIncognitoSet(currentServerId)?.delete(m.id);
                registerIncognitoTimelineSession(currentServerId, sessionNameForCreate, {
                  ...(m.sessionInstanceId ? { sessionInstanceId: m.sessionInstanceId } : {}),
                  ...(m.runtimeEpoch !== undefined ? { runtimeEpoch: m.runtimeEpoch } : {}),
                });
              }
              const foundIdx = indexById ? indexById.get(m.id) : next.findIndex((s) => s.id === m.id);
              const existingIdx = foundIdx !== undefined && foundIdx !== -1 ? foundIdx : undefined;
              if (existingIdx !== undefined) {
                const existing = next[existingIdx];
                if (isOlderActivityGeneration(m.activityGeneration, getKnownActivityGeneration(existing.id, existing.activityGeneration))) continue;
                const preserveQuota = isQuotaPreservingSubSessionType(existing.type);
                const transportPendingPatch = buildTransportPendingSyncPatch(
                  existing,
                  m,
                  existing.sessionName,
                );
                const candidateWithoutMeta: SubSession = {
                  ...existing,
                  ...(isIncog || existing.incognito ? { incognito: true, serverId: currentServerId ?? existing.serverId } : {}),
                  ...(m.sessionType ? { type: m.sessionType } : {}),
                  ...(m.runtimeType != null
                    ? { runtimeType: m.runtimeType }
                    : m.sessionType
                      ? { runtimeType: getSessionRuntimeType(m.sessionType) }
                      : {}),
                  ...(m.providerId !== undefined && { providerId: m.providerId }),
                  ...((isIncog || existing.incognito)
                    ? { providerSessionId: null }
                    : (m.providerSessionId !== undefined ? { providerSessionId: m.providerSessionId } : {})),
                  ...(m.state != null && { state: m.state as SubSession['state'] }),
                  ...(m.state === 'idle'
                    ? { authoritativeIdleAt: existing.authoritativeIdleAt }
                    : m.state === 'running'
                      ? { authoritativeIdleAt: undefined }
                      : {}),
                  ...(m.sessionInstanceId !== undefined && { sessionInstanceId: m.sessionInstanceId }),
                  ...(m.runtimeEpoch !== undefined && { runtimeEpoch: m.runtimeEpoch }),
                  ...(m.cwd != null && { cwd: m.cwd }),
                  ...(m.label !== undefined && { label: m.label ?? null }),
                  ...(m.ccPresetId !== undefined && { ccPresetId: m.ccPresetId }),
                  ...(m.modelDisplay != null && { modelDisplay: m.modelDisplay }),
                  ...(m.requestedModel !== undefined && { requestedModel: m.requestedModel }),
                  ...(m.activeModel !== undefined && { activeModel: m.activeModel }),
                  ...((m.planLabel != null || (!preserveQuota && m.planLabel === null)) ? { planLabel: m.planLabel } : {}),
                  ...((m.quotaLabel != null || (!preserveQuota && m.quotaLabel === null)) ? { quotaLabel: m.quotaLabel } : {}),
                  ...((m.quotaUsageLabel != null || (!preserveQuota && m.quotaUsageLabel === null)) ? { quotaUsageLabel: m.quotaUsageLabel } : {}),
                  ...((m.quotaMeta != null || (!preserveQuota && m.quotaMeta === null)) ? { quotaMeta: m.quotaMeta } : {}),
                  ...(m.effort != null && { effort: m.effort }),
                  ...(m.contextNamespace !== undefined && { contextNamespace: m.contextNamespace }),
                  ...(m.contextNamespaceDiagnostics !== undefined && { contextNamespaceDiagnostics: m.contextNamespaceDiagnostics }),
                  ...(m.executionCloneKind !== undefined && { executionCloneKind: m.executionCloneKind }),
                  ...(m.parentRunId !== undefined && { parentRunId: m.parentRunId }),
                  ...mergeWireSubSessionTransportConfig(existing, m),
                  ...(m.supervisionMode !== undefined && { supervisionMode: m.supervisionMode }),
                  ...(m.supervisionHeartbeat !== undefined && {
                    supervisionHeartbeat: parseSupervisionHeartbeatSnapshot(m.supervisionHeartbeat),
                  }),
                  ...transportPendingPatch,
                  ...(m.qwenModel != null && { qwenModel: m.qwenModel }),
                  ...(m.qwenAuthType != null && { qwenAuthType: m.qwenAuthType }),
                  ...(m.qwenAvailableModels != null && { qwenAvailableModels: m.qwenAvailableModels }),
                  ...((m.codexAvailableModels != null || (!preserveQuota && m.codexAvailableModels === null)) ? { codexAvailableModels: m.codexAvailableModels } : {}),
                };
                recordActivityGeneration(existing.id, m.activityGeneration as ActivityGenerationLike | undefined);
                if (looselyEqual(existing, candidateWithoutMeta)) continue;
                ensureClone();
                next[existingIdx] = {
                  ...candidateWithoutMeta,
                  ...(m.activityGeneration !== undefined ? { activityGeneration: m.activityGeneration as ActivityGenerationLike } : {}),
                  updatedAt: now,
                };
              } else {
                const transportPendingPatch = buildTransportPendingSyncPatch({}, m, sessionNameForCreate);
                recordActivityGeneration(m.id, m.activityGeneration as ActivityGenerationLike | undefined);
                ensureClone();
                indexById?.set(m.id, next.length);
                next.push({
                  id: m.id,
                  sessionInstanceId: m.sessionInstanceId ?? null,
                  runtimeEpoch: m.runtimeEpoch ?? null,
                  serverId: ((isIncog || disableHttpLoadRef.current) ? currentServerId : '') ?? '',
                  type: m.sessionType || 'shell',
                  sessionName: sessionNameForCreate,
                  runtimeType: m.runtimeType ?? getSessionRuntimeType(m.sessionType || 'shell'),
                  providerId: m.providerId ?? null,
                  providerSessionId: isIncog ? null : (m.providerSessionId ?? null),
                  cwd: m.cwd || null,
                  label: m.label || null,
                  ccPresetId: m.ccPresetId ?? null,
                  parentSession: m.parentSession || null,
                  createdAt: now,
                  updatedAt: now,
                  state: (m.state || 'idle') as SubSession['state'],
                  ...(isIncog ? { incognito: true } : {}),
                  ...(m.activityGeneration !== undefined ? { activityGeneration: m.activityGeneration as ActivityGenerationLike } : {}),
                  qwenModel: m.qwenModel ?? null,
                  requestedModel: m.requestedModel ?? null,
                  activeModel: m.activeModel ?? m.modelDisplay ?? null,
                  qwenAuthType: m.qwenAuthType ?? null,
                  qwenAvailableModels: m.qwenAvailableModels ?? null,
                  codexAvailableModels: m.codexAvailableModels ?? null,
                  modelDisplay: m.modelDisplay ?? null,
                  planLabel: m.planLabel ?? null,
                  quotaLabel: m.quotaLabel ?? null,
                  quotaUsageLabel: m.quotaUsageLabel ?? null,
                  quotaMeta: m.quotaMeta ?? null,
                  effort: m.effort ?? null,
                  contextNamespace: m.contextNamespace ?? null,
                  contextNamespaceDiagnostics: m.contextNamespaceDiagnostics ?? null,
                  executionCloneKind: m.executionCloneKind ?? null,
                  parentRunId: m.parentRunId ?? null,
                  transportConfig: m.transportConfig ?? null,
                  ...(normalizeTransportConfigVersion(m.transportConfigVersion ?? m.configVersion) !== undefined
                    ? { transportConfigVersion: normalizeTransportConfigVersion(m.transportConfigVersion ?? m.configVersion) }
                    : {}),
                  supervisionMode: m.supervisionMode ?? null,
                  supervisionHeartbeat: parseSupervisionHeartbeatSnapshot(m.supervisionHeartbeat),
                  ...transportPendingPatch,
                });
              }
            }
            return cloned ? next : prev;
          });
        }
        return;
      }

      // Targeted label-only update from confirmed remote session_rename (never creates a placeholder row).
      if (msg.type === SESSION_CONTROL_RPC_MSG.SUBSESSION_LABEL_UPDATED) {
        const m = msg as { id?: unknown; label?: unknown };
        const targetId = typeof m.id === 'string' ? m.id : '';
        if (!targetId) return;
        const nextLabel = typeof m.label === 'string' ? m.label : null;
        setSubSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === targetId);
          if (idx === -1) return prev;
          if ((prev[idx].label ?? null) === nextLabel) return prev;
          return replaceAtIfChanged(prev, idx, { ...prev[idx], label: nextLabel, updatedAt: Date.now() });
        });
        return;
      }

      if (msg.type === SUBSESSION_PIN_WIRE_MSG.UPDATED) {
        let update: SubSessionPinWireUpdate | null = null;
        let committedId = '';
        setSubSessions((prev) => {
          const applied = applySubSessionPinWireUpdate(prev, msg as Record<string, unknown>, mergeWireSubSessionTransportConfig);
          update = applied.update;
          if (applied.committedId) committedId = applied.committedId;
          return applied.next as SubSession[];
        });
        if (committedId) pinOpSeqRef.current.set(committedId, (pinOpSeqRef.current.get(committedId) ?? 0) + 1);
        resolveIncognitoPinAck(pendingIncognitoPinAcksRef.current, update);
        if (update) onSubSessionPinUpdatedRef.current?.(update);
        return;
      }

      // Sub-session removed by daemon (stopped/cleaned up server-side)
      if (msg.type === 'subsession.removed') {
        const m = msg as { id?: unknown; sessionName?: unknown };
        const rawSession = typeof m.sessionName === 'string' ? m.sessionName : '';
        const removedId = typeof m.id === 'string' && m.id
          ? m.id
          : (rawSession.startsWith('deck_sub_') ? rawSession.slice('deck_sub_'.length) : '');
        if (removedId) {
          const activeServer = serverIdRef.current;
          latestActivityGenerationByIdRef.current.delete(removedId);
          getPendingIncognitoSet(activeServer)?.delete(removedId);
          forgetIncognitoTimelineSessions(activeServer, rawSession || toSessionName(removedId));
          setSubSessions((prev) => prev.filter((s) => s.id !== removedId));
        }
        return;
      }

      if (msg.type === 'session.error') {
        const m = msg as { id?: unknown; session?: unknown; sessionName?: unknown; message?: unknown; errorCode?: unknown };
        const rawSession = typeof m.sessionName === 'string' && m.sessionName
          ? m.sessionName
          : (typeof m.session === 'string' && m.session ? m.session : '');
        const errId = typeof m.id === 'string' && m.id
          ? m.id
          : (rawSession.startsWith('deck_sub_') ? rawSession.slice('deck_sub_'.length) : '');
        const messageText = typeof m.message === 'string' ? m.message : '';
        const errorCode = typeof m.errorCode === 'string' ? m.errorCode : '';
        const activeServer = serverIdRef.current;
        const pendingSet = getPendingIncognitoSet(activeServer);
        const isIncognitoUnsupported = messageText === SESSION_INCOGNITO_UNSUPPORTED;
        const isPendingIncognitoError = messageText === SESSION_INCOGNITO_UNSUPPORTED || /incognito/i.test(messageText);
        if (errId && (pendingSet?.has(errId) || isIncognitoUnsupported)) {
          pendingSet?.delete(errId);
          forgetIncognitoTimelineSessions(activeServer, rawSession || toSessionName(errId));
          setSubSessions((prev) => prev.filter((s) => s.id !== errId));
        } else if (errId && errorCode === CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE) {
          setSubSessions((prev) => prev.map((s) => (
            s.id === errId && s.state === 'starting' ? { ...s, state: 'error' } : s
          )));
        } else if (!errId && isPendingIncognitoError && pendingSet && pendingSet.size > 0) {
          const rollbackIds = new Set(pendingSet);
          pendingSet.clear();
          for (const id of rollbackIds) {
            forgetIncognitoTimelineSessions(activeServer, toSessionName(id));
          }
          setSubSessions((prev) => prev.filter((s) => !rollbackIds.has(s.id)));
        }
        return;
      }

      // Sub-session metadata sync from daemon (start, restart, set_model, periodic refresh)
      if (msg.type === 'subsession.sync') {
        const m = msg as any;
        if (m.id) {
          getPendingIncognitoSet(serverIdRef.current)?.delete(m.id);
          setSubSessions((prev) => {
            const idx = prev.findIndex((s) => s.id === m.id);
            if (idx === -1) return prev;
            const s = prev[idx]!;
            if (isOlderActivityGeneration(m.activityGeneration, getKnownActivityGeneration(s.id, s.activityGeneration))) return prev;
            const preserveQuota = isQuotaPreservingSubSessionType(s.type);
            const transportPendingPatch = buildTransportPendingSyncPatch(s, m, s.sessionName);
            const candidate: SubSession = {
              ...s,
              ...(m.incognito === true || s.incognito ? { incognito: true } : {}),
              ...(m.state ? { state: m.state as SubSession['state'] } : {}),
              ...(m.state === 'idle'
                ? { authoritativeIdleAt: s.authoritativeIdleAt }
                : m.state === 'running'
                  ? { authoritativeIdleAt: undefined }
                  : {}),
              ...(m.sessionInstanceId !== undefined ? { sessionInstanceId: m.sessionInstanceId } : {}),
              ...(m.runtimeEpoch !== undefined ? { runtimeEpoch: m.runtimeEpoch } : {}),
              ...(m.cwd !== undefined ? { cwd: m.cwd } : {}),
              ...(m.label !== undefined ? { label: m.label } : {}),
              ...(m.ccPresetId !== undefined ? { ccPresetId: m.ccPresetId } : {}),
              ...(m.qwenModel !== undefined ? { qwenModel: m.qwenModel } : {}),
              ...((m.codexAvailableModels != null || (!preserveQuota && m.codexAvailableModels === null)) ? { codexAvailableModels: m.codexAvailableModels } : {}),
              ...(m.requestedModel !== undefined ? { requestedModel: m.requestedModel } : {}),
              ...(m.activeModel !== undefined ? { activeModel: m.activeModel } : {}),
              ...(m.modelDisplay !== undefined ? { modelDisplay: m.modelDisplay } : {}),
              ...((m.planLabel != null || (!preserveQuota && m.planLabel === null)) ? { planLabel: m.planLabel } : {}),
              ...((m.quotaLabel != null || (!preserveQuota && m.quotaLabel === null)) ? { quotaLabel: m.quotaLabel } : {}),
              ...((m.quotaUsageLabel != null || (!preserveQuota && m.quotaUsageLabel === null)) ? { quotaUsageLabel: m.quotaUsageLabel } : {}),
              ...((m.quotaMeta != null || (!preserveQuota && m.quotaMeta === null)) ? { quotaMeta: m.quotaMeta } : {}),
              ...(m.effort !== undefined ? { effort: m.effort } : {}),
              ...(m.contextNamespace !== undefined ? { contextNamespace: m.contextNamespace } : {}),
              ...(m.contextNamespaceDiagnostics !== undefined ? { contextNamespaceDiagnostics: m.contextNamespaceDiagnostics } : {}),
              ...(m.executionCloneKind !== undefined ? { executionCloneKind: m.executionCloneKind } : {}),
              ...(m.parentRunId !== undefined ? { parentRunId: m.parentRunId } : {}),
              ...mergeWireSubSessionTransportConfig(s, m),
              ...(m.supervisionMode !== undefined ? { supervisionMode: m.supervisionMode } : {}),
              ...(m.supervisionHeartbeat !== undefined ? {
                supervisionHeartbeat: parseSupervisionHeartbeatSnapshot(m.supervisionHeartbeat),
              } : {}),
              ...transportPendingPatch,
            };
            return applySubSessionCandidate(prev, idx, candidate, m.activityGeneration as ActivityGenerationLike | undefined);
          });
        }
        return;
      }

      if (msg.type === 'timeline.event') {
        const ev = msg.event;
        if (isValidTransportQueueWireEvent(ev.payload) && applyStructuredQueueEvent(ev.payload)) return;
        if (ev.type === TRANSPORT_QUEUE_DELIVERY_EVENT_TYPE) {
          const subSessionName = ev.sessionId;
          if (!subSessionName || !subSessionName.startsWith('deck_sub_')) return;
          const payload = ev.payload as Record<string, unknown>;
          const clientMessageId = typeof payload.clientMessageId === 'string' ? payload.clientMessageId.trim() : '';
          if (!clientMessageId) return;
          const incomingVersion = extractTransportPendingVersion(payload.pendingMessageVersion);
          const queueEpoch = typeof payload.queueEpoch === 'string' ? payload.queueEpoch : undefined;
          const queueAuthorityId = typeof payload.queueAuthorityId === 'string' ? payload.queueAuthorityId : undefined;
          setSubSessions((prev) => {
            const idx = prev.findIndex((s) => s.sessionName === subSessionName);
            if (idx === -1) return prev;
            const existing = prev[idx];
            const incomingGen = (payload as Record<string, unknown>).activityGeneration as ActivityGenerationLike | undefined;
            if (isOlderActivityGeneration(
              incomingGen,
              getKnownActivityGeneration(existing.id, existing.activityGeneration),
            )) return prev;
            if (existing.queueEpoch && queueEpoch && existing.queueEpoch !== queueEpoch) return prev;
            if (existing.queueAuthorityId && queueAuthorityId && existing.queueAuthorityId !== queueAuthorityId) return prev;
            const nextQueue = removeTransportPendingEntryForUserMessage(
              existing.transportPendingMessageEntries,
              existing.transportPendingMessages,
              { clientMessageId },
              subSessionName,
            );
            const advancedVersion = nextTransportQueueVersion(existing.transportPendingMessageVersion ?? undefined, incomingVersion);
            const settledIds = [...new Set([...(existing.transportPendingSettledMessageIds ?? []), clientMessageId])].sort();
            if (!nextQueue.changed) {
              if (advancedVersion === (existing.transportPendingMessageVersion ?? undefined)
                && settledIds.length === (existing.transportPendingSettledMessageIds?.length ?? 0)
                && settledIds.every((id, index) => id === existing.transportPendingSettledMessageIds?.[index])) {
                recordActivityGeneration(existing.id, incomingGen);
                return prev;
              }
              return applySubSessionCandidate(prev, idx, {
                ...existing,
                transportPendingMessageVersion: advancedVersion,
                transportPendingSettledMessageIds: settledIds,
              }, incomingGen);
            }
            return applySubSessionCandidate(prev, idx, {
              ...existing,
              state: existing.state === 'queued' && nextQueue.messages.length === 0 ? 'running' : existing.state,
              transportPendingMessages: nextQueue.messages,
              transportPendingMessageEntries: nextQueue.entries,
              transportPendingMessageVersion: advancedVersion,
              transportPendingSettledMessageIds: settledIds,
            }, incomingGen);
          });
          return;
        }
        if (ev.type === 'user.message') {
          const subSessionName = ev.sessionId;
          if (!subSessionName || !subSessionName.startsWith('deck_sub_')) return;
          const incomingVersion = extractTransportPendingVersion(ev.payload.pendingMessageVersion);
          setSubSessions((prev) => {
            const idx = prev.findIndex((s) => s.sessionName === subSessionName);
            if (idx === -1) return prev;
            const existing = prev[idx]!;
            const incomingGen = (ev.payload as Record<string, unknown>).activityGeneration as ActivityGenerationLike | undefined;
            if (isOlderActivityGeneration(
              incomingGen,
              getKnownActivityGeneration(existing.id, existing.activityGeneration),
            )) return prev;
            const nextQueue = removeTransportPendingEntryForUserMessage(
              existing.transportPendingMessageEntries,
              existing.transportPendingMessages,
              {
                clientMessageId: ev.payload.clientMessageId,
                commandId: ev.payload.commandId,
                text: ev.payload.text,
              },
              subSessionName,
            );
            const advancedVersion = nextTransportQueueVersion(existing.transportPendingMessageVersion ?? undefined, incomingVersion);
            const settledId = typeof ev.payload.clientMessageId === 'string' ? ev.payload.clientMessageId.trim() : '';
            const settledIds = settledId
              ? [...new Set([...(existing.transportPendingSettledMessageIds ?? []), settledId])].sort()
              : existing.transportPendingSettledMessageIds;
            if (!nextQueue.changed) {
              if (advancedVersion === (existing.transportPendingMessageVersion ?? undefined)
                && settledIds === existing.transportPendingSettledMessageIds) {
                recordActivityGeneration(existing.id, incomingGen);
                return prev;
              }
              return applySubSessionCandidate(prev, idx, {
                ...existing,
                transportPendingMessageVersion: advancedVersion,
                ...(settledIds ? { transportPendingSettledMessageIds: settledIds } : {}),
              }, incomingGen);
            }
            return applySubSessionCandidate(prev, idx, {
              ...existing,
              state: existing.state === 'queued' && nextQueue.messages.length === 0 ? 'running' : existing.state,
              transportPendingMessages: nextQueue.messages,
              transportPendingMessageEntries: nextQueue.entries,
              transportPendingMessageVersion: advancedVersion,
              ...(settledIds ? { transportPendingSettledMessageIds: settledIds } : {}),
            }, incomingGen);
          });
          return;
        }
        if (ev.type === 'session.state') {
          state = String(ev.payload?.state ?? '');
          sessionName = ev.sessionId;
        } else if (ev.type === 'agent.status') {
          const agentStatus = ev.payload?.status;
          if (typeof agentStatus === 'string' && (isWorkingSessionState(agentStatus) || agentStatus === 'working' || agentStatus === 'compacting')) {
            state = 'running';
            sessionName = ev.sessionId;
          } else {
            return;
          }
        } else if (isRunningTimelineEvent(ev)) {
          state = 'running';
          sessionName = ev.sessionId;
        } else {
          return;
        }
      } else if (msg.type === 'session.idle') {
        state = 'idle';
        sessionName = msg.session as string | undefined;
      } else {
        return;
      }

      if (!sessionName || !sessionName.startsWith('deck_sub_')) return;
      if (state && state !== 'starting' && state !== 'error') {
        getPendingIncognitoSet(serverIdRef.current)?.delete(sessionName.slice('deck_sub_'.length));
      }
      if (state === 'queued' || state === 'running' || state === 'idle') {
        // Streaming text, tool calls and repeated session.state frames say
        // "running"/"idle" again and again: keep the same array when nothing
        // changed so App (and every mounted window) is not re-rendered for it.
        setSubSessions((prev) => {
          const idx = prev.findIndex((s) => s.sessionName === sessionName);
          if (idx === -1) return prev;
          const isTimelineSessionState = msg.type === 'timeline.event' && msg.event.type === 'session.state';
          const statePayload = msg.type === 'timeline.event' && msg.event.payload && typeof msg.event.payload === 'object'
            ? msg.event.payload as Record<string, unknown>
            : undefined;
          if (isTimelineSessionState) {
            const incomingGen = statePayload?.activityGeneration as ActivityGenerationLike | undefined;
            const patch = resolveTimelineSessionStatePatch({
              payload: statePayload,
              eventTs: msg.event.ts,
              currentState: prev[idx].state,
              currentAuthoritativeIdleAt: prev[idx].authoritativeIdleAt,
              currentActivityGeneration: getKnownActivityGeneration(prev[idx].id, prev[idx].activityGeneration),
            });
            if (!patch) return prev;
            const transportPendingPatch = buildTransportPendingSyncPatch(prev[idx], statePayload ?? {}, sessionName);
            return applySubSessionCandidate(prev, idx, {
              ...prev[idx],
              state: patch.state as SubSession['state'],
              ...(patch.hasAuthoritativeIdleAtPatch
                ? { authoritativeIdleAt: patch.authoritativeIdleAt }
                : {}),
              ...transportPendingPatch,
            }, incomingGen);
          }
          const incomingGen = statePayload?.activityGeneration as ActivityGenerationLike | undefined;
          if (isOlderActivityGeneration(incomingGen, getKnownActivityGeneration(prev[idx].id, prev[idx].activityGeneration))) {
            return prev;
          }
          const authoritativeIdleAtPatch = state === 'idle'
            ? {
                authoritativeIdleAt: prev[idx].state !== 'idle' || prev[idx].authoritativeIdleAt == null
                  ? Date.now()
                  : prev[idx].authoritativeIdleAt,
              }
            : state === 'running'
              ? { authoritativeIdleAt: undefined }
              : {};
          return applySubSessionCandidate(prev, idx, {
            ...prev[idx],
            state: state as SubSession['state'],
            ...authoritativeIdleAtPatch,
          }, incomingGen);
        });
        return;
      }
      if (state !== 'stopping' && state !== 'stopped' && state !== 'error') return;
      setSubSessions((prev) => {
        const idx = prev.findIndex((s) => s.sessionName === sessionName);
        if (idx === -1) return prev;
        if (prev[idx].state === state) return prev;
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          state: state as SubSession['state'],
        };
        return next;
      });
    });
  }, [ws, serverId]);

  const create = useCallback(async (
    type: string,
    shellBin?: string,
    cwd?: string,
    label?: string,
    extra?: Record<string, unknown>,
  ): Promise<SubSession | null> => {
    const requestServerId = serverId;
    if (!requestServerId) return null;
    const requestDisableHttpLoad = disableHttpLoadRef.current;
    const requestWs = ws;
    const autoBootstrap = extra?.autoBootstrap === true;
    const rethrowRetryable = extra?.rethrowRetryable === true;
    try {
      const effectiveParentSession = (extra?.parentSession as string | undefined) ?? activeSession ?? null;
      const siblings = subSessions.filter((s) =>
        (!s.serverId || s.serverId === requestServerId) && s.parentSession === effectiveParentSession,
      );
      // Auto-generate label if not provided: agentType + incrementing number
      let effectiveLabel = label;
      if (!effectiveLabel) {
        const prefix = getAutoSessionLabelPrefix(type);
        let n = siblings.filter((s) => s.type === type).length + 1;
        effectiveLabel = `${prefix}${n}`;
        while (siblings.some((s) => s.label === effectiveLabel)) { n++; effectiveLabel = `${prefix}${n}`; }
      } else {
        // Prevent duplicate labels within the same parent session
        if (siblings.some((s) => s.label === effectiveLabel)) {
          let n = 2;
          while (siblings.some((s) => s.label === `${effectiveLabel}${n}`)) n++;
          effectiveLabel = `${effectiveLabel}${n}`;
        }
      }
      const ccSessionId = type === 'claude-code' ? crypto.randomUUID() : undefined;
      const description = extra?.description as string | undefined;
      const ccPresetId = extra?.ccPreset as string | undefined;
      const requestedModel = (extra?.requestedModel as string | undefined) ?? (extra?.model as string | undefined);
      const transportConfig = extra?.transportConfig as Record<string, unknown> | undefined;
      const incognito = extra?.incognito === true;
      const wsExtras = extra
        ? Object.fromEntries(
            Object.entries(extra).filter(([key]) => key !== 'autoBootstrap' && key !== 'rethrowRetryable'),
          )
        : undefined;
      const requestRelayOrigin = relayOriginRef.current;
      const createBody = {
        type,
        shellBin,
        cwd,
        label: effectiveLabel,
        ccSessionId,
        parentSession: effectiveParentSession,
        description,
        ccPresetId,
        requestedModel: requestedModel ?? null,
        activeModel: requestedModel ?? null,
        effort: (extra?.thinking as SubSession['effort'] | undefined) ?? null,
        transportConfig: transportConfig ?? null,
        ...(incognito ? { incognito: true } : {}),
        ...(autoBootstrap ? { autoBootstrap: true } : {}),
      };
      const res = requestRelayOrigin
        ? await relayApiFetch<Awaited<ReturnType<typeof apiCreate>>>(
            requestRelayOrigin,
            `/api/server/${encodeURIComponent(requestServerId)}/sub-sessions`,
            { method: 'POST', body: JSON.stringify(createBody) },
          )
        : await apiCreate(requestServerId, createBody);
      const responseServerId = res.subSession.serverId || requestServerId;
      if (responseServerId !== requestServerId) {
        return null;
      }
      const stillSameContext = serverIdRef.current === requestServerId
        && relayOriginRef.current === requestRelayOrigin
        && disableHttpLoadRef.current === requestDisableHttpLoad;

      if (res.reused === true) {
        const reusedType = res.subSession.type || type;
        const reusedSub: SubSession = {
          ...res.subSession,
          serverId: responseServerId,
          sessionName: res.sessionName,
          runtimeType: res.subSession.runtimeType ?? getSessionRuntimeType(reusedType),
          providerId: res.subSession.providerId ?? (getSessionRuntimeType(reusedType) === 'transport' ? reusedType : null),
          state: 'unknown',
          ...(res.subSession.incognito === true ? { incognito: true } : {}),
        };
        const existingSnapshot = stillSameContext
          ? rawSubSessionsSnapshotRef.current.find((s) => s.id === res.id)
          : undefined;
        setSubSessions(
          (prev) => (prev.some((s) => s.id === res.id) ? prev : [...prev, reusedSub]),
          requestServerId,
        );
        return existingSnapshot ?? reusedSub;
      }
      const isPrivate = incognito || res.subSession.incognito === true;
      if (isPrivate && (!stillSameContext || !requestWs || !connectedRef.current)) {
        return null;
      }
      if (isPrivate) {
        registerIncognitoTimelineSession(requestServerId, res.sessionName);
        getPendingIncognitoSet(requestServerId)?.add(res.id);
      }
      const sub: SubSession = {
        ...res.subSession,
        serverId: responseServerId,
        sessionName: res.sessionName,
        runtimeType: res.subSession.runtimeType ?? getSessionRuntimeType(type),
        providerId: res.subSession.providerId ?? (getSessionRuntimeType(type) === 'transport' ? type : null),
        state: 'starting',
        requestedModel: res.subSession.requestedModel ?? requestedModel ?? null,
        activeModel: res.subSession.activeModel ?? requestedModel ?? null,
        effort: (extra?.thinking as SubSession['effort'] | undefined) ?? res.subSession.effort ?? null,
        transportConfig: res.subSession.transportConfig ?? transportConfig ?? null,
        ...(isPrivate ? { incognito: true } : {}),
      };
      setSubSessions(
        (prev) => (prev.some((s) => s.id === sub.id) ? prev : [...prev, sub]),
        requestServerId,
      );
      if (res.startDisposition === 'dispatched' || res.startDisposition === 'queued') {
        return sub;
      }
      if (!stillSameContext || !requestWs || !connectedRef.current) {
        return sub;
      }
      if (requestWs.targetsServer && !requestWs.targetsServer(requestServerId)) {
        return sub;
      }
      // Send full subsession.start for transport agents or process agents with CC/transportConfig extras.
      if (isTransportSessionAgentType(type) || extra?.ccPreset || extra?.ccInitPrompt || extra?.transportConfig) {
        requestWs.send({
          type: 'subsession.start',
          id: sub.id,
          sessionType: type,
          cwd,
          ccSessionId,
          parentSession: effectiveParentSession,
          ...(wsExtras ?? {}),
        });
      } else {
        requestWs.subSessionStart(sub.id, type, shellBin, cwd, ccSessionId, effectiveParentSession ?? undefined);
      }
      return sub;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Sub-session create failed:', msg);
      if (!autoBootstrap) {
        onCreateErrorRef.current?.(i18next.t('session.create_failed', { error: msg }));
      }
      if (rethrowRetryable) {
        const status = typeof (err as { status?: unknown })?.status === 'number'
          ? (err as { status: number }).status
          : null;
        if (status === null || status === 429 || status >= 500) {
          throw err;
        }
      }
      return null;
    }
  }, [serverId, ws, connected, activeSession, subSessions]);

  const close = useCallback(async (id: string) => {
    if (!serverId) return;
    const sub = subSessions.find((s) => s.id === id);
    if (!sub) return;
    const targetWs = ws && (!ws.targetsServer || ws.targetsServer(serverId)) ? ws : null;
    // Stop the session
    targetWs?.subSessionStop?.(sub.sessionName);
    if (sub.incognito && (!targetWs || !connected)) {
      getPendingIncognitoSet(serverId)?.delete(id);
      forgetIncognitoTimelineSessions(serverId, sub.sessionName);
      setSubSessions((prev) => prev.filter((s) => s.id !== id), serverId);
      return;
    }
    // Keep the sub-session visible until daemon/server confirm successful close.
    setSubSessions((prev) => prev.map((s) =>
      s.id === id ? { ...s, state: 'stopping' } : s,
    ), serverId);
  }, [serverId, ws, connected, subSessions, getPendingIncognitoSet, setSubSessions]);

  const restart = useCallback(async (id: string) => {
    if (!serverId || !ws) return;
    if (ws.targetsServer && !ws.targetsServer(serverId)) return;
    const sub = subSessions.find((s) => s.id === id);
    if (!sub || sub.incognito) return;
    // In-place restart: daemon kills and recreates with same ID/name.
    // PG record stays — no close + create cycle.
    ws.subSessionRestart(sub.sessionName);
    setSubSessions((prev) => prev.map((s) =>
      s.id === id ? { ...s, state: 'starting' } : s,
    ));
  }, [serverId, ws, subSessions]);

  const rename = useCallback(async (id: string, label: string) => {
    const targetServerId = serverId;
    if (!targetServerId) return;
    const sub = subSessions.find((s) => s.id === id);
    if (sub?.incognito) {
      const targetWs = ws && (!ws.targetsServer || ws.targetsServer(targetServerId)) ? ws : null;
      targetWs?.send({ type: 'subsession.rename', sessionName: sub.sessionName, label });
    } else {
      const targetRelayOrigin = relayOriginRef.current;
      if (targetRelayOrigin) {
        await relayApiFetch(
          targetRelayOrigin,
          `/api/server/${encodeURIComponent(targetServerId)}/sub-sessions/${encodeURIComponent(id)}`,
          { method: 'PATCH', body: JSON.stringify({ label }) },
        ).catch(() => {});
      } else {
        await patchSubSession(targetServerId, id, { label }).catch(() => {});
      }
    }
    setSubSessions((prev) => prev.map((s) =>
      s.id === id ? { ...s, label } : s,
    ), targetServerId);
  }, [serverId, subSessions, ws, setSubSessions]);

  const setSubSessionPinned = useCallback(async (id: string, pinned: boolean): Promise<PersistSubSessionPinResult> => {
    const targetServerId = serverId;
    if (!targetServerId) return { ok: false, confirmed: false, error: 'no_server' };
    const sub = rawSubSessionsSnapshotRef.current.find((s) => s.id === id)
      ?? rawSubSessionsSnapshotRef.current.find((s) => s.sessionName === id);
    if (!sub) return { ok: false, confirmed: false, error: 'session_not_found' };
    const opSeq = (pinOpSeqRef.current.get(sub.id) ?? 0) + 1;
    pinOpSeqRef.current.set(sub.id, opSeq);
    const opEpoch = scopeEpochRef.current;
    const prevPinned = isSubSessionPinned(sub);
    const baseVersion = normalizeTransportConfigVersion(sub.transportConfigVersion);
    setSubSessions((prev) => prev.map((s) => (s.id === sub.id ? { ...s, transportConfig: patchTransportConfigPinned(s.transportConfig, pinned) ?? null } : s)), targetServerId);
    const waitForIncognitoAck = sub.incognito ? createIncognitoPinAckWaiter(pendingIncognitoPinAcksRef.current, { subId: sub.id, sessionName: sub.sessionName, expectedPinned: pinned }) : undefined;
    const res = await persistSubSessionPinChange({ serverId: targetServerId, sub, pinned, relayOrigin: relayOriginRef.current, ws, waitForIncognitoAck });
    if (res.ok && res.confirmed && !sub.incognito && opEpoch === scopeEpochRef.current && res.transportConfig !== undefined) {
      setSubSessions((prev) => prev.map((s) => (s.id === sub.id ? { ...s, ...mergeWireSubSessionTransportConfig(s, res) } : s)), targetServerId);
    } else if ((!res.ok || !res.confirmed) && opEpoch === scopeEpochRef.current) {
      setSubSessions((prev) => rollbackSubSessionPinOnly(prev, { subId: sub.id, expectedInstanceId: sub.sessionInstanceId, opSeq, latestOpSeq: pinOpSeqRef.current.get(sub.id), baseVersion, prevPinned }) as SubSession[], targetServerId);
      if (!res.ok && res.error && res.error !== 'ws_unavailable') onCreateErrorRef.current?.(i18next.t('session.pin_save_failed', { error: res.error }));
    }
    return res;
  }, [serverId, ws, setSubSessions]);

  /** Update local state for a sub-session (does NOT write to DB — caller handles that). */
  const updateLocal = useCallback((
    id: string,
    fields: Partial<Pick<SubSession,
      'type' | 'runtimeType' | 'runtimeEpoch' | 'label' | 'description' | 'cwd' | 'state' | 'authoritativeIdleAt' | 'transportConfig'
      | 'ccPresetId' | 'requestedModel' | 'activeModel' | 'modelDisplay'
    >>,
    switchGuard?: { baseline?: SessionSwitchBaseline | null; applied?: AppliedSessionRestartState | null } | null,
  ) => {
    setSubSessions((prev) => {
      const idx = prev.findIndex((s) => s.id === id);
      if (idx === -1) return prev;
      const existing = prev[idx];
      if (switchGuard && isSessionSwitchSupersededBySync(existing, switchGuard.baseline, switchGuard.applied)) {
        return prev;
      }
      let changed = false;
      for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
        if (existing[key] !== fields[key]) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      return replaceAtIfChanged(prev, idx, { ...existing, ...fields });
    });
  }, []);

  // When switching to a server that already has a cached/seeded snapshot
  // (e.g. aggregate hot-pool switch), surface it on the very first render
  // frame instead of flashing empty while waiting for the passive effect.
  const cachedForCurrentServer = (!disableHttpLoad && serverId && loadedServerId !== serverId)
    ? cachedByServerRef.current.get(serverId)
    : undefined;
  const effectiveSubSessions = cachedForCurrentServer ?? subSessions;
  const effectiveLoadedServerId = cachedForCurrentServer ? serverId : loadedServerId;

  // Filter sub-sessions by active main session (show direct and nested descendants belonging to it).
  // When no active session is selected yet (e.g. during server/session switch), return empty
  // so sub-sessions from other main sessions never flash before the active session settles.
  const visibleSubSessions = useMemo(() => {
    if (!activeSession) return [];
    const bySessionName = new Map<string, SubSession>();
    const byId = new Map<string, SubSession>();
    for (const s of effectiveSubSessions) {
      bySessionName.set(s.sessionName, s);
      byId.set(s.id, s);
    }
    const cache = new Map<string, boolean>();
    const isUnderActive = (s: SubSession): boolean => {
      if (s.sessionName === activeSession || s.id === activeSession) return true;
      if (!s.parentSession) return true;
      const visited = new Set<string>();
      let cur: SubSession | undefined = s;
      while (cur) {
        const parent: string | null | undefined = cur.parentSession;
        if (!parent) return true;
        if (parent === activeSession) return true;
        const cached = cache.get(cur.sessionName);
        if (cached !== undefined) return cached;
        if (visited.has(cur.sessionName)) return false;
        visited.add(cur.sessionName);
        cur = bySessionName.get(parent) ?? byId.get(parent);
      }
      return false;
    };
    return effectiveSubSessions.filter((s) => {
      if (serverId && s.serverId && s.serverId !== serverId) return false;
      const ok = isUnderActive(s);
      if (s.parentSession) cache.set(s.sessionName, ok);
      return ok;
    });
  }, [effectiveSubSessions, activeSession, serverId]);

  /**
   * Synchronously seed a server's sub-session snapshot (e.g. from the aggregate
   * hot pool on cross-server switch) so the first frame shows real sub-sessions
   * before background HTTP reconciliation finishes.
   */
  const seedServerSnapshot = useCallback((targetServerId: string, items: readonly SubSession[], targetRelayOrigin: string | null = null): SubSession[] => {
    const copy = [...items];
    const normRelay = targetRelayOrigin ? normalizeRelayOrigin(targetRelayOrigin) : null;
    const key = cacheScopeKeyFor(targetServerId, normRelay);
    syncIncognitoStore(targetServerId, copy, normRelay);
    cachedByServerRef.current.set(key, copy);
    if (serverIdRef.current === targetServerId && relayOriginRef.current === normRelay) {
      rawSubSessionsSnapshotRef.current = copy;
      loadedServerIdRef.current = targetServerId;
      loadedRelayOriginRef.current = normRelay;
      setSubSessionsRaw(copy);
      setLoadedServerId(targetServerId);
      setLoadedRelayOrigin(normRelay);
    }
    return copy;
  }, [syncIncognitoStore, cacheScopeKeyFor]);

  const getSnapshotById = useCallback(
    (id: string) => rawSubSessionsSnapshotRef.current.find((s) => s.id === id),
    [],
  );

  return { subSessions: effectiveSubSessions, visibleSubSessions, loadedServerId: effectiveLoadedServerId, loadedRelayOrigin, authoritativeLoadedServerId, create, close, restart, rename, setSubSessionPinned, updateLocal, hydrateShared, seedServerSnapshot, getSnapshotById };
}
