import {
  WORKSPACE_AGGREGATE_ACTIVE_STORAGE_PREFIX,
  WORKSPACE_AGGREGATE_MAX_ITEMS,
} from '@shared/workspace-aggregate.js';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import type { SharedEntrySummary } from './api.js';
import type { SubSession } from './hooks/useSubSessions.js';
import { formatSessionTabLabel } from './format-label.js';
import { getServerPresence, type UnifiedServerItem } from './unified-server-projection.js';
import { safeLocalStorageSetItem, safeLocalStorageRemoveItem } from './local-storage-quota.js';
import { isSubSessionName, isWorkerSessionName } from './session-list-merge.js';
import { resolveSharedEntryForWorkspaceSession } from './shared-server-tabs.js';
import type { SessionInfo } from './types.js';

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
    subSessions,
  } = params;

  const serverById = new Map<string, UnifiedServerItem>();
  for (const s of servers) serverById.set(s.id, s);

  const brainByKey = new Map<string, GlobalTaskBrainSummary>();
  for (const b of brains) {
    if (b.accessScope === 'org_oversight') continue;
    if (!isWorkspaceAggregateEligibleSessionName(b.sessionName)) continue;
    if (serversLoaded && !serverById.has(b.serverId)) continue;
    brainByKey.set(workspaceAggregateItemKey(b.serverId, b.sessionName), b);
  }

  const activeSessionByName = new Map<string, SessionInfo>();
  for (const s of activeServerSessions) activeSessionByName.set(s.name, s);

  return items
    .filter((item) => isWorkspaceAggregateEligibleSessionName(item.sessionName))
    .map((item) => {
    const tabId = encodeWorkspaceAggregateTabId(item.serverId, item.sessionName);
    const server = serverById.get(item.serverId);
    const brain = brainByKey.get(workspaceAggregateItemKey(item.serverId, item.sessionName));

    const serverMissing = serversLoaded && !server;
    const serverOnline = server
      ? getServerPresence(server) === 'online'
      : (!serversLoaded && Boolean(brain?.serverOnline));
    const serverName = server?.name || (!serverMissing ? brain?.serverName : undefined) || item.serverName || item.serverId;
    const isSharedIn = Boolean(server?.isSharedIn);

    const isOnActiveServer = activeServerId !== null && item.serverId === activeServerId;
    const activeLive = isOnActiveServer ? activeSessionByName.get(item.sessionName) : undefined;
    const cachedLive = !isOnActiveServer
      ? cachedServerSessions?.get(item.serverId)?.find((s) => s.name === item.sessionName)
      : undefined;
    const liveSession = isOnActiveServer ? activeLive : undefined;

    const matchingSharedEntry = isSharedIn && sharedEntries
      ? resolveSharedEntryForWorkspaceSession(
          sharedEntries,
          item.serverId,
          item.sessionName,
          isOnActiveServer ? subSessions : undefined,
          deniedSharedEntryIds,
        )
      : null;

    const sharedGrantMissing = Boolean(
      isSharedIn
      && sharedEntries
      && sharedEntriesLoaded
      && !matchingSharedEntry,
    );

    const sessionMissing = Boolean(
      serverMissing
      || sharedGrantMissing
      || (isOnActiveServer && activeServerSessionsLoaded && serverOnline && !activeLive),
    );
    const effectiveBrain = !serverMissing && !sharedGrantMissing ? brain : undefined;

    // Priority:
    // - On active server: direct WS/REST activeLive > effectiveBrain > item
    // - On non-active server: live globalTaskModeStore effectiveBrain > matchingSharedEntry > cached REST snapshot > item
    const project = isOnActiveServer
      ? (activeLive?.project || effectiveBrain?.projectName || item.project || item.sessionName)
      : (effectiveBrain?.projectName || cachedLive?.project || item.project || item.sessionName);
    const rawLabel = isOnActiveServer
      ? (activeLive?.label ?? (effectiveBrain?.label || item.label || null))
      : (effectiveBrain?.label || matchingSharedEntry?.targetLabel || cachedLive?.label || item.label || null);
    const agentType = isOnActiveServer
      ? (activeLive?.agentType || effectiveBrain?.agentType || item.agentType || 'worker')
      : (effectiveBrain?.agentType || cachedLive?.agentType || item.agentType || 'worker');
    const state: SessionInfo['state'] = serverMissing || sessionMissing || !serverOnline
      ? 'stopped'
      : isOnActiveServer && activeLive
        ? activeLive.state
        : effectiveBrain
          ? normalizeBrainState(effectiveBrain.state, serverOnline)
          : cachedLive
            ? cachedLive.state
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
      ...(isOnActiveServer && activeLive?.error ? { error: activeLive.error } : {}),
      ...(isOnActiveServer && activeLive?.runtimeType ? { runtimeType: activeLive.runtimeType } : (cachedLive?.runtimeType ? { runtimeType: cachedLive.runtimeType } : {})),
      ...(isOnActiveServer && activeLive?.sharedState ? { sharedState: activeLive.sharedState } : {}),
      ...(isOnActiveServer && activeLive?.incognito ? { incognito: true } : {}),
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

export function writeWorkspaceAggregateViewActive(scope: string, active: boolean): void {
  const key = activeStorageKey(scope);
  if (active) {
    safeLocalStorageSetItem(key, '1');
  } else {
    safeLocalStorageRemoveItem(key);
  }
}
