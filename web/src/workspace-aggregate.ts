import {
  WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_MAX_ITEMS,
  WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID,
} from '@shared/workspace-aggregate.js';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import type { SharedEntrySummary } from './api.js';
import type { SubSession } from './hooks/useSubSessions.js';
import { formatSessionTabLabel } from './format-label.js';
import { getServerPresence, type UnifiedServerItem } from './unified-server-projection.js';
import {
  safeCriticalLocalStorageSetItem,
  safeLocalStorageSetItem,
  safeLocalStorageRemoveItem,
} from './local-storage-quota.js';
import { isSubSessionName, isWorkerSessionName } from './session-list-merge.js';
import {
  filterActiveSharedEntriesForServer,
  hasWholeServerShareGrant,
  resolveSharedEntryForWorkspaceSession,
} from './shared-server-tabs.js';
import type { SessionInfo } from './types.js';
export {
  WORKSPACE_AGGREGATE_SERVER_COLOR_PALETTE,
  hashWorkspaceServerId,
  resolveWorkspaceAggregateServerColors,
  type WorkspaceServerAccentColor,
} from './workspace-aggregate-colors.js';

export interface WorkspaceAggregateItem {
  serverId: string;
  sessionName: string;
  serverName?: string;
  label?: string;
  project?: string;
  agentType?: string;
  addedAt: number;
}

export interface WorkspaceAggregatePreference {
  version: 1;
  items: WorkspaceAggregateItem[];
}

export interface WorkspaceAggregateItemInput {
  serverId: string;
  sessionName: string;
  serverName?: string | null;
  label?: string | null;
  project?: string | null;
  agentType?: string | null;
  addedAt?: number;
}

export interface WorkspaceAggregateKey {
  serverId: string;
  sessionName: string;
}

export interface WorkspaceAggregateSessionMatch {
  serverId: string;
  mainSessionName: string;
  subSessionName: string | null;
}

export interface ResolvedWorkspaceAggregateTab {
  tabId: string;
  serverId: string;
  sessionName: string;
  serverName: string;
  serverOnline: boolean;
  serverMissing: boolean;
  sessionMissing: boolean;
  isSharedIn: boolean;
  displayLabel: string;
  project: string;
  agentType: string;
  state: SessionInfo['state'];
  error?: string | null;
  runtimeType?: SessionInfo['runtimeType'];
  sharedState?: SessionInfo['sharedState'];
  incognito?: boolean;
  liveSession?: SessionInfo;
}

export const DEFAULT_WORKSPACE_AGGREGATE_PREFERENCE: WorkspaceAggregatePreference = {
  version: 1,
  items: [],
};

/** Composite key helper ensuring identical session names across distinct servers never collide. */
export function workspaceAggregateItemKey(serverId: string, sessionName: string): string {
  return `${serverId}\0${sessionName}`;
}

/** Returns true when a Workspace Aggregate tab cannot be selected or delivered to for sharing. */
export function isWorkspaceAggregateTabUnavailableForShare(
  tab: ResolvedWorkspaceAggregateTab | null | undefined,
  failedTarget?: { serverId: string; sessionName: string } | null,
): boolean {
  if (!tab) return true;
  if (tab.serverMissing || tab.sessionMissing) return true;
  if (
    failedTarget
    && failedTarget.serverId === tab.serverId
    && failedTarget.sessionName === tab.sessionName
  ) {
    return true;
  }
  return false;
}

/** Reversible DOM-safe composite tab identifier for aggregate tab rendering & pointer drag. */
export function encodeWorkspaceAggregateTabId(serverId: string, sessionName: string): string {
  return `${encodeURIComponent(serverId)}::${encodeURIComponent(sessionName)}`;
}

export function decodeWorkspaceAggregateTabId(tabId: string): WorkspaceAggregateKey | null {
  const sep = tabId.indexOf('::');
  if (sep <= 0) return null;
  try {
    const serverId = decodeURIComponent(tabId.slice(0, sep));
    const sessionName = decodeURIComponent(tabId.slice(sep + 2));
    if (!serverId || !sessionName) return null;
    return { serverId, sessionName };
  } catch {
    return null;
  }
}

export function isWorkspaceAggregateEligibleSessionName(sessionName: string | null | undefined): boolean {
  if (typeof sessionName !== 'string') return false;
  const trimmed = sessionName.trim();
  if (!trimmed) return false;
  return !isSubSessionName(trimmed) && !isWorkerSessionName(trimmed);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeWorkspaceAggregateItems(raw: unknown): WorkspaceAggregateItem[] {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items))
      ? (raw as { items: unknown[] }).items
      : [];
  const seen = new Set<string>();
  const out: WorkspaceAggregateItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const serverId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
    const sessionName = typeof obj.sessionName === 'string' ? obj.sessionName.trim() : '';
    if (!serverId || !isWorkspaceAggregateEligibleSessionName(sessionName)) continue;
    const key = workspaceAggregateItemKey(serverId, sessionName);
    if (seen.has(key)) continue;
    seen.add(key);
    const serverName = normalizeOptionalString(obj.serverName);
    const label = normalizeOptionalString(obj.label);
    const project = normalizeOptionalString(obj.project);
    const agentType = normalizeOptionalString(obj.agentType);
    const addedAt = typeof obj.addedAt === 'number' && Number.isFinite(obj.addedAt) && obj.addedAt >= 0
      ? Math.trunc(obj.addedAt)
      : 0;
    out.push({
      serverId,
      sessionName,
      ...(serverName ? { serverName } : {}),
      ...(label ? { label } : {}),
      ...(project ? { project } : {}),
      ...(agentType ? { agentType } : {}),
      addedAt,
    });
    if (out.length >= WORKSPACE_AGGREGATE_MAX_ITEMS) break;
  }
  return out;
}

export function normalizeWorkspaceAggregatePreference(raw: unknown): WorkspaceAggregatePreference {
  return {
    version: 1,
    items: normalizeWorkspaceAggregateItems(raw),
  };
}

export function hasWorkspaceAggregateItem(
  items: readonly WorkspaceAggregateItem[],
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): boolean {
  if (!serverId || !sessionName) return false;
  return items.some((item) => item.serverId === serverId && item.sessionName === sessionName);
}

/**
 * Resolve whether `sessionName` on `serverId` maps to a pinned Workspace Aggregate
 * main tab — either directly as a pinned main session, or as a child sub-session
 * whose `parentSession` is pinned in `items`.
 */
export function resolveWorkspaceAggregateTargetForSession(
  items: readonly WorkspaceAggregateItem[],
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  subSessions?: readonly Pick<SubSession, 'id' | 'sessionName' | 'parentSession'>[],
): WorkspaceAggregateSessionMatch | null {
  const sid = typeof serverId === 'string' ? serverId.trim() : '';
  const target = typeof sessionName === 'string' ? sessionName.trim() : '';
  if (!sid || !target || items.length === 0) return null;

  if (isWorkspaceAggregateEligibleSessionName(target) && hasWorkspaceAggregateItem(items, sid, target)) {
    return {
      serverId: sid,
      mainSessionName: target,
      subSessionName: null,
    };
  }

  const subIdMatch = target.match(/^deck_sub_(.+)$/);
  const matchedSub = subSessions?.find((candidate) => (
    candidate.sessionName === target
    || (subIdMatch ? candidate.id === subIdMatch[1] : false)
    || candidate.id === target
  ));
  if (
    matchedSub?.parentSession
    && isWorkspaceAggregateEligibleSessionName(matchedSub.parentSession)
    && hasWorkspaceAggregateItem(items, sid, matchedSub.parentSession)
  ) {
    return {
      serverId: sid,
      mainSessionName: matchedSub.parentSession,
      subSessionName: matchedSub.sessionName || target,
    };
  }
  return null;
}

/**
 * Resolve `sessionName` to a pinned aggregate tab, or when already inside Aggregated Workbench
 * on the active server, keep an unparented/legacy sub-session attached to the active pinned main tab
 * instead of ejecting the user back into single-server view.
 */
export function resolveWorkspaceAggregateNavigationTarget(params: {
  items: readonly WorkspaceAggregateItem[];
  serverId: string | null | undefined;
  sessionName: string | null | undefined;
  subSessions?: readonly Pick<SubSession, 'id' | 'sessionName' | 'parentSession'>[];
  inAggregateView: boolean;
  activeMainSessionName?: string | null;
  preferWorkspaceAggregate?: boolean;
}): WorkspaceAggregateSessionMatch | null {
  if (!params.preferWorkspaceAggregate) return null;
  const direct = resolveWorkspaceAggregateTargetForSession(
    params.items,
    params.serverId,
    params.sessionName,
    params.subSessions,
  );
  if (direct) return direct;
  const sid = typeof params.serverId === 'string' ? params.serverId.trim() : '';
  const target = typeof params.sessionName === 'string' ? params.sessionName.trim() : '';
  const activeMain = typeof params.activeMainSessionName === 'string' ? params.activeMainSessionName.trim() : '';
  if (!params.inAggregateView || !sid || !target || !activeMain) return null;
  if (!hasWorkspaceAggregateItem(params.items, sid, activeMain)) return null;
  const subIdMatch = target.match(/^deck_sub_(.+)$/);
  const matchedSub = params.subSessions?.find((candidate) => (
    candidate.sessionName === target
    || (subIdMatch ? candidate.id === subIdMatch[1] : false)
    || candidate.id === target
  ));
  if (!matchedSub) return null;
  if (!matchedSub.parentSession || !matchedSub.parentSession.trim()) {
    return {
      serverId: sid,
      mainSessionName: activeMain,
      subSessionName: matchedSub.sessionName || target,
    };
  }
  return null;
}

export function addWorkspaceAggregateItem(
  items: readonly WorkspaceAggregateItem[],
  input: WorkspaceAggregateItemInput,
): WorkspaceAggregateItem[] {
  const serverId = input.serverId.trim();
  const sessionName = input.sessionName.trim();
  if (!serverId || !isWorkspaceAggregateEligibleSessionName(sessionName)) {
    return normalizeWorkspaceAggregateItems(items);
  }
  const normalized = normalizeWorkspaceAggregateItems(items);
  const existingIdx = normalized.findIndex((it) => it.serverId === serverId && it.sessionName === sessionName);
  const serverName = normalizeOptionalString(input.serverName);
  const label = normalizeOptionalString(input.label);
  const project = normalizeOptionalString(input.project);
  const agentType = normalizeOptionalString(input.agentType);
  if (existingIdx !== -1) {
    const existing = normalized[existingIdx]!;
    const merged: WorkspaceAggregateItem = {
      ...existing,
      ...(serverName ? { serverName } : {}),
      ...(label ? { label } : {}),
      ...(project ? { project } : {}),
      ...(agentType ? { agentType } : {}),
    };
    if (
      merged.serverName === existing.serverName
      && merged.label === existing.label
      && merged.project === existing.project
      && merged.agentType === existing.agentType
    ) {
      return normalized;
    }
    const next = [...normalized];
    next[existingIdx] = merged;
    return next;
  }
  if (normalized.length >= WORKSPACE_AGGREGATE_MAX_ITEMS) return normalized;
  const addedAt = typeof input.addedAt === 'number' && Number.isFinite(input.addedAt) && input.addedAt >= 0
    ? Math.trunc(input.addedAt)
    : Date.now();
  return [
    ...normalized,
    {
      serverId,
      sessionName,
      ...(serverName ? { serverName } : {}),
      ...(label ? { label } : {}),
      ...(project ? { project } : {}),
      ...(agentType ? { agentType } : {}),
      addedAt,
    },
  ];
}

export function removeWorkspaceAggregateItem(
  items: readonly WorkspaceAggregateItem[],
  serverId: string,
  sessionName: string,
): WorkspaceAggregateItem[] {
  const normalized = normalizeWorkspaceAggregateItems(items);
  const filtered = normalized.filter((it) => !(it.serverId === serverId && it.sessionName === sessionName));
  return filtered.length === normalized.length ? normalized : filtered;
}

export function toggleWorkspaceAggregateItem(
  items: readonly WorkspaceAggregateItem[],
  input: WorkspaceAggregateItemInput,
): { items: WorkspaceAggregateItem[]; added: boolean } {
  if (hasWorkspaceAggregateItem(items, input.serverId, input.sessionName)) {
    return {
      items: removeWorkspaceAggregateItem(items, input.serverId, input.sessionName),
      added: false,
    };
  }
  return {
    items: addWorkspaceAggregateItem(items, input),
    added: true,
  };
}

export function reorderWorkspaceAggregateItems(
  items: readonly WorkspaceAggregateItem[],
  from: WorkspaceAggregateKey,
  to: WorkspaceAggregateKey,
  insertAfter: boolean,
): WorkspaceAggregateItem[] {
  const normalized = normalizeWorkspaceAggregateItems(items);
  if (from.serverId === to.serverId && from.sessionName === to.sessionName) return normalized;
  const fromIdx = normalized.findIndex((it) => it.serverId === from.serverId && it.sessionName === from.sessionName);
  const toIdx = normalized.findIndex((it) => it.serverId === to.serverId && it.sessionName === to.sessionName);
  if (fromIdx === -1 || toIdx === -1) return normalized;
  const next = [...normalized];
  const [moved] = next.splice(fromIdx, 1);
  if (!moved) return normalized;
  const adjustedToIdx = fromIdx < toIdx ? toIdx - 1 : toIdx;
  const insertIdx = insertAfter ? adjustedToIdx + 1 : adjustedToIdx;
  next.splice(insertIdx, 0, moved);
  return next;
}

function normalizeBrainState(raw: string | undefined, serverOnline: boolean): SessionInfo['state'] {
  switch (raw) {
    case 'queued':
    case 'running':
    case 'idle':
    case 'stopped':
    case 'stopping':
    case 'error':
    case 'unknown':
      return raw;
    default:
      return serverOnline ? 'unknown' : 'stopped';
  }
}

export function deriveAggregateDisplayLabel(input: {
  label?: string | null;
  project?: string | null;
  sessionName: string;
}): string {
  return formatSessionTabLabel({
    name: input.sessionName,
    label: input.label ?? null,
    project: input.project ?? input.sessionName,
    role: input.sessionName.endsWith('_brain') ? 'brain' : 'w1',
  });
}

/**
 * Shared authorization predicate for global-task brain summaries across the picker and
 * aggregate tab resolver. Rejects `org_oversight` and non-main sessions unconditionally,
 * enforces `server_share` on whole-server shares, and requires explicit main-session grants
 * with a direct share scope on partial shared servers.
 */
export function isAuthorizedWorkspaceBrain(
  brain: GlobalTaskBrainSummary,
  server: UnifiedServerItem | undefined,
  options?: {
    serversLoaded?: boolean;
    hasWholeServerGrant?: boolean;
    allowedMainSessionNames?: ReadonlySet<string>;
  },
): boolean {
  if (brain.accessScope === 'org_oversight') return false;
  if (!isWorkspaceAggregateEligibleSessionName(brain.sessionName)) return false;
  if (!server) {
    if (options?.serversLoaded ?? true) return false;
    return brain.accessScope === undefined || brain.accessScope === 'owner';
  }
  if (server.isSharedIn) {
    if (options?.hasWholeServerGrant) {
      return brain.accessScope === 'server_share';
    }
    if (!options?.allowedMainSessionNames?.has(brain.sessionName)) return false;
    return brain.accessScope === 'session_share' || brain.accessScope === 'server_share';
  }
  return brain.accessScope === undefined || brain.accessScope === 'owner';
}

export function resolveWorkspaceAggregateTabs(params: {
  items: readonly WorkspaceAggregateItem[];
  servers: readonly UnifiedServerItem[];
  serversLoaded?: boolean;
  brains: readonly GlobalTaskBrainSummary[];
  activeServerId: string | null;
  activeServerSessions: readonly SessionInfo[];
  activeServerSessionsLoaded?: boolean;
  cachedServerSessions?: ReadonlyMap<string, readonly SessionInfo[]>;
  sharedEntries?: readonly SharedEntrySummary[];
  sharedEntriesLoaded?: boolean;
  deniedSharedEntryIds?: ReadonlySet<string>;
  subSessions?: readonly SubSession[];
}): ResolvedWorkspaceAggregateTab[] {
  const {
    items,
    servers,
    serversLoaded = true,
    brains,
    activeServerId,
    activeServerSessions,
    activeServerSessionsLoaded = false,
    cachedServerSessions,
    sharedEntries,
    sharedEntriesLoaded = false,
    deniedSharedEntryIds,
  } = params;

  const serverById = new Map<string, UnifiedServerItem>();
  const shareScopeByServerId = new Map<string, { hasWholeGrant: boolean; allowedMainNames: Set<string> }>();
  for (const s of servers) {
    serverById.set(s.id, s);
    if (s.isSharedIn && sharedEntries) {
      const activeShared = filterActiveSharedEntriesForServer(sharedEntries, s.id, deniedSharedEntryIds);
      const hasWholeGrant = hasWholeServerShareGrant(sharedEntries, s.id, deniedSharedEntryIds);
      const allowedMainNames = new Set<string>();
      for (const entry of activeShared) {
        if (entry.target.kind === 'main' && isWorkspaceAggregateEligibleSessionName(entry.target.sessionName)) {
          allowedMainNames.add(entry.target.sessionName);
        }
      }
      shareScopeByServerId.set(s.id, { hasWholeGrant, allowedMainNames });
    }
  }

  const brainByKey = new Map<string, GlobalTaskBrainSummary>();
  for (const b of brains) {
    const server = serverById.get(b.serverId);
    const shareScope = shareScopeByServerId.get(b.serverId);
    if (!isAuthorizedWorkspaceBrain(b, server, {
      serversLoaded,
      hasWholeServerGrant: shareScope?.hasWholeGrant ?? false,
      allowedMainSessionNames: shareScope?.allowedMainNames,
    })) {
      continue;
    }
    brainByKey.set(workspaceAggregateItemKey(b.serverId, b.sessionName), b);
  }

  const activeSessionByName = new Map<string, SessionInfo>();
  for (const s of activeServerSessions) activeSessionByName.set(s.name, s);

  return items
    .filter((item) => isWorkspaceAggregateEligibleSessionName(item.sessionName))
    .map((item) => {
    const tabId = encodeWorkspaceAggregateTabId(item.serverId, item.sessionName);
    const server = serverById.get(item.serverId);

    const serverMissing = serversLoaded && !server;
    const isSharedIn = Boolean(server?.isSharedIn);

    // Check authorization BEFORE reading live, cached, or brain metadata.
    const matchingSharedEntry = !serverMissing && isSharedIn && sharedEntries
      ? resolveSharedEntryForWorkspaceSession(
          sharedEntries,
          item.serverId,
          item.sessionName,
          undefined,
          deniedSharedEntryIds,
        )
      : null;

    const sharedGrantMissing = Boolean(
      !serverMissing
      && isSharedIn
      && sharedEntries
      && sharedEntriesLoaded
      && !matchingSharedEntry,
    );

    const isAuthorized = !serverMissing && !sharedGrantMissing;

    const brain = isAuthorized
      ? brainByKey.get(workspaceAggregateItemKey(item.serverId, item.sessionName))
      : undefined;

    const serverOnline = server
      ? getServerPresence(server) === 'online'
      : (!serversLoaded && isAuthorized && Boolean(brain?.serverOnline));
    const serverName = server?.name || (isAuthorized ? brain?.serverName : undefined) || item.serverName || item.serverId;

    const isOnActiveServer = activeServerId !== null && item.serverId === activeServerId;
    const activeLive = isAuthorized && isOnActiveServer
      ? activeSessionByName.get(item.sessionName)
      : undefined;
    const cachedLive = isAuthorized && !isOnActiveServer
      ? cachedServerSessions?.get(item.serverId)?.find((s) => s.name === item.sessionName)
      : undefined;

    const sessionMissing = Boolean(
      serverMissing
      || sharedGrantMissing
      || (isOnActiveServer && activeServerSessionsLoaded && serverOnline && !activeLive),
    );
    const canExposeResolvedData = isAuthorized && !sessionMissing;
    const liveSession = canExposeResolvedData && isOnActiveServer ? activeLive : undefined;
    const effectiveBrain = canExposeResolvedData ? brain : undefined;
    const effectiveCachedLive = canExposeResolvedData ? cachedLive : undefined;
    const effectiveSharedEntry = canExposeResolvedData ? matchingSharedEntry : null;

    // Priority (only when authorized and not missing):
    // - On active server: direct WS/REST activeLive > effectiveBrain > item
    // - On non-active server: live globalTaskModeStore effectiveBrain > effectiveSharedEntry > effectiveCachedLive > item
    const project = isOnActiveServer
      ? (liveSession?.project || effectiveBrain?.projectName || item.project || item.sessionName)
      : (effectiveBrain?.projectName || effectiveCachedLive?.project || item.project || item.sessionName);
    const rawLabel = isOnActiveServer
      ? (liveSession?.label ?? (effectiveBrain?.label || item.label || null))
      : (effectiveBrain?.label || effectiveSharedEntry?.targetLabel || effectiveCachedLive?.label || item.label || null);
    const agentType = isOnActiveServer
      ? (liveSession?.agentType || effectiveBrain?.agentType || item.agentType || 'worker')
      : (effectiveBrain?.agentType || effectiveCachedLive?.agentType || item.agentType || 'worker');
    const state: SessionInfo['state'] = serverMissing || sessionMissing || !serverOnline
      ? 'stopped'
      : isOnActiveServer && liveSession && (activeServerSessionsLoaded || liveSession.state !== 'unknown')
        ? liveSession.state
        : effectiveBrain
          ? normalizeBrainState(effectiveBrain.state, serverOnline)
          : isOnActiveServer && liveSession
            ? liveSession.state
            : effectiveCachedLive
              ? effectiveCachedLive.state
              : 'unknown';

    const displayLabel = deriveAggregateDisplayLabel({
      label: rawLabel,
      project,
      sessionName: item.sessionName,
    });

    return {
      tabId,
      serverId: item.serverId,
      sessionName: item.sessionName,
      serverName,
      serverOnline,
      serverMissing,
      sessionMissing,
      isSharedIn,
      displayLabel,
      project,
      agentType,
      state,
      ...(canExposeResolvedData && liveSession?.error ? { error: liveSession.error } : {}),
      ...(canExposeResolvedData && liveSession?.runtimeType
        ? { runtimeType: liveSession.runtimeType }
        : (canExposeResolvedData && effectiveCachedLive?.runtimeType ? { runtimeType: effectiveCachedLive.runtimeType } : {})),
      ...(canExposeResolvedData && liveSession?.sharedState ? { sharedState: liveSession.sharedState } : {}),
      ...(canExposeResolvedData && liveSession?.incognito ? { incognito: true } : {}),
      ...(liveSession ? { liveSession } : {}),
    };
  });
}

function activeStorageKey(scope: string): string {
  return `${WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX}${encodeURIComponent(scope || 'anonymous')}`;
}

export function readWorkspaceAggregateViewActive(scope: string): boolean {
  try {
    return localStorage.getItem(activeStorageKey(scope)) === '1';
  } catch {
    return false;
  }
}

export interface WorkspaceAggregateTarget {
  serverId: string;
  sessionName: string;
}

function lastTargetStorageKey(scope: string): string {
  return `${WORKSPACE_AGGREGATE_LAST_TARGET_STORAGE_PREFIX}${encodeURIComponent(scope || 'anonymous')}`;
}

export function readWorkspaceAggregateLastTarget(scope: string): WorkspaceAggregateTarget | null {
  try {
    const raw = localStorage.getItem(lastTargetStorageKey(scope));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceAggregateTarget> | null;
    const serverId = typeof parsed?.serverId === 'string' ? parsed.serverId.trim() : '';
    const sessionName = typeof parsed?.sessionName === 'string' ? parsed.sessionName.trim() : '';
    if (!serverId || !isWorkspaceAggregateEligibleSessionName(sessionName)) {
      return null;
    }
    return { serverId, sessionName };
  } catch {
    return null;
  }
}

export function writeWorkspaceAggregateLastTarget(
  scope: string,
  target: WorkspaceAggregateTarget | null,
): void {
  const key = lastTargetStorageKey(scope);
  if (!target) {
    safeLocalStorageRemoveItem(key);
    return;
  }
  const serverId = target.serverId.trim();
  const sessionName = target.sessionName.trim();
  if (!serverId || !isWorkspaceAggregateEligibleSessionName(sessionName)) {
    return;
  }
  safeCriticalLocalStorageSetItem(
    key,
    JSON.stringify({ serverId, sessionName }),
    { preferredServerId: serverId },
  );
}

export function clearWorkspaceAggregateLastTarget(scope: string): void {
  safeLocalStorageRemoveItem(lastTargetStorageKey(scope));
}

export function shouldHoldWorkspaceAggregateTargetForDiscovery(params: {
  tab: ResolvedWorkspaceAggregateTab | undefined;
  sharedEntriesLoaded: boolean;
  sharedDiscoveryRetryPending: boolean;
  isKnownSharedServer: boolean;
  blockedTargetKeys?: ReadonlySet<string>;
  failedTarget?: { serverId: string; sessionName: string } | null;
}): boolean {
  const {
    tab,
    sharedEntriesLoaded,
    sharedDiscoveryRetryPending,
    isKnownSharedServer,
    blockedTargetKeys,
    failedTarget,
  } = params;
  if (!tab) return false;
  const targetKey = workspaceAggregateItemKey(tab.serverId, tab.sessionName);
  if (blockedTargetKeys?.has(targetKey)) return false;
  if (failedTarget && failedTarget.serverId === tab.serverId && failedTarget.sessionName === tab.sessionName) {
    return false;
  }
  const mayBeShared = tab.serverMissing || tab.isSharedIn || isKnownSharedServer;
  if (!mayBeShared) return false;
  return !sharedEntriesLoaded || sharedDiscoveryRetryPending;
}

export function writeWorkspaceAggregateViewActive(scope: string, active: boolean): void {
  const key = activeStorageKey(scope);
  if (active) {
    safeLocalStorageSetItem(key, '1');
  } else {
    safeLocalStorageRemoveItem(key);
  }
}

export interface WorkspaceNavServerTarget<TServer extends { id: string; name?: string | null; isSharedIn?: boolean } = UnifiedServerItem> {
  readonly id: string;
  readonly name: string;
  readonly isWorkspaceAggregate: boolean;
  readonly server?: TServer;
  readonly isSharedIn?: boolean;
}

/**
 * Builds the unified ordered server-rail navigation target list with Workspace
 * Aggregate as slot #1 (`index 0`) followed by every unfolded server.
 */
export function buildServerRailNavTargets<TServer extends { id: string; name?: string | null; isSharedIn?: boolean }>(
  unfoldedServers: readonly TServer[],
  workspaceTitle: string,
  includeWorkspaceAggregate = true,
): readonly WorkspaceNavServerTarget<TServer>[] {
  const serverTargets: WorkspaceNavServerTarget<TServer>[] = unfoldedServers.map((server) => ({
    id: server.id,
    name: server.name || server.id,
    isWorkspaceAggregate: false,
    server,
    isSharedIn: server.isSharedIn,
  }));
  if (!includeWorkspaceAggregate) return serverTargets;
  return [
    {
      id: WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID,
      name: workspaceTitle,
      isWorkspaceAggregate: true,
      isSharedIn: false,
    },
    ...serverTargets,
  ];
}

/**
 * Resolves the active navigation rail ID: returns `WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID`
 * while Workspace Aggregate view is active outside manual Dashboard, `null` on Dashboard,
 * or the active pending-share / selected server ID otherwise.
 */
export function resolveCurrentServerRailNavId(params: {
  aggregateViewActive: boolean;
  manualDashboard: boolean;
  pendingServerId?: string | null;
  pendingPreserveAggregateView?: boolean;
  selectedServerId: string | null | undefined;
}): string | null {
  // If an in-flight share open is preserving Workspace Aggregate (e.g. a shared tab inside
  // Workspace is still connecting), Workspace Aggregate remains the current rail position.
  if (
    params.aggregateViewActive
    && !params.manualDashboard
    && (!params.pendingServerId || params.pendingPreserveAggregateView)
  ) {
    return WORKSPACE_AGGREGATE_VIRTUAL_SERVER_ID;
  }
  // Prefer an active in-flight non-aggregate share target so consecutive shortcuts/swipes
  // step from it even while manualDashboard or aggregateViewActive hasn't cleared yet.
  if (params.pendingServerId) return params.pendingServerId;
  if (params.manualDashboard) return null;
  return params.selectedServerId ?? null;
}

const WORKSPACE_SERVER_BADGE_MAX_CHARS = 8;
const WORKSPACE_SERVER_BADGE_HEAD_CHARS = 4;
const WORKSPACE_SERVER_BADGE_TAIL_CHARS = 2;

/**
 * Formats a server name for compact workspace aggregate tab badges.
 * Preserves names up to 8 Unicode codepoints intact and middle-truncates longer
 * names with `..` while always keeping at least 6 real characters visible.
 */
export function formatWorkspaceAggregateServerBadge(serverName: string): string {
  const trimmed = serverName.trim();
  if (!trimmed) return '';
  const chars = Array.from(trimmed);
  if (chars.length <= WORKSPACE_SERVER_BADGE_MAX_CHARS) return trimmed;
  return `${chars.slice(0, WORKSPACE_SERVER_BADGE_HEAD_CHARS).join('')}..${chars.slice(-WORKSPACE_SERVER_BADGE_TAIL_CHARS).join('')}`;
}
