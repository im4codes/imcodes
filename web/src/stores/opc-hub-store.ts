/**
 * Lightweight external store bridging the standalone OPC 2.0 Hub modal with
 * existing App() surfaces (Aggregated Workbench primary pinning, session
 * jumping, MCP settings pre-fill, CEO starter prompt handoff, shared skills
 * invalidation, owner alerts, and optional enterprise console navigation)
 * without prop-drilling or root useState churn.
 */
import { useEffect, useState } from 'preact/hooks';
import { WORKSPACE_AGGREGATE_MAX_ITEMS } from '@shared/workspace-aggregate.js';
import type { OrgDispatchLiveRuntime } from '@shared/org-dispatches.js';
import type { ServerMessage } from '../ws-client.js';
import {
  normalizeWorkspaceAggregateItems,
  workspaceAggregateItemKey,
  type WorkspaceAggregateItem,
  type WorkspaceAggregateItemInput,
} from '../workspace-aggregate.js';
import { registerAuthScopedCleanup } from './auth-scope.js';

export interface OpcRemoteWsLike {
  readonly connected?: boolean;
  onMessage(handler: (msg: ServerMessage) => void): () => void;
  requestSessionList?(): void;
}

export interface AcquiredOpcRemoteWs {
  ws: OpcRemoteWsLike | null;
  release: () => void;
}

export interface OpcAppBridge {
  pinTargetsToAggregate?: (items: readonly WorkspaceAggregateItemInput[], activateView?: boolean) => void;
  isAggregateItemPinned?: (serverId: string, sessionName: string) => boolean;
  jumpToSession?: (serverId: string, sessionName: string) => void;
  getSessionLiveRuntime?: (
    serverId: string | null | undefined,
    sessionName: string | null | undefined,
  ) => OrgDispatchLiveRuntime | undefined;
  getActiveServerId?: () => string | null;
  acquireServerWs?: (serverId: string) => Promise<AcquiredOpcRemoteWs>;
  fetchRemoteServerSessions?: (serverId: string) => Promise<readonly { name: string; state: string }[]>;
  fetchRemoteServerSubSessions?: (serverId: string) => Promise<readonly { sessionName: string; state?: string | null }[]>;
  openMcpSettings?: (initialQuery: string) => void;
  openEnterpriseConsole?: () => void;
}

export interface PendingMcpQuery {
  query: string;
  token: number;
}

export interface PendingCeoDraft {
  serverId?: string | null;
  sessionName?: string | null;
  prompt: string;
  token: number;
}

export type OpcOwnerAlertKind = 'ask_user' | 'council_disagreement' | 'drift' | 'missed_commitment';

export interface OpcOwnerAlert {
  id: string;
  kind: OpcOwnerAlertKind;
  serverId?: string | null;
  sessionName?: string | null;
  title: string;
  summary?: string;
  createdAt: number;
}

export interface OpcHubTransientState {
  pendingMcpQuery: PendingMcpQuery | null;
  pendingCeoDraft: PendingCeoDraft | null;
  sidebarGroupByOrgNonce: number;
  aggregatePinVersion: number;
  skillsVersionByServer: Readonly<Record<string, number>>;
  ownerAlerts: readonly OpcOwnerAlert[];
}

const BLUEPRINT_PREF_PREFIX = 'imcodes_opc_blueprint:';
const EMPTY_VERSIONS: Readonly<Record<string, number>> = Object.freeze({});
const EMPTY_ALERTS: readonly OpcOwnerAlert[] = Object.freeze([]);

const INITIAL_STATE: OpcHubTransientState = Object.freeze({
  pendingMcpQuery: null,
  pendingCeoDraft: null,
  sidebarGroupByOrgNonce: 0,
  aggregatePinVersion: 0,
  skillsVersionByServer: EMPTY_VERSIONS,
  ownerAlerts: EMPTY_ALERTS,
});

let transientState: OpcHubTransientState = INITIAL_STATE;
let appBridge: OpcAppBridge = {};
let seq = 0;
let cleanupRegistered = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    transientState = INITIAL_STATE;
    emit();
  });
}

/**
 * Pure helper placing OPC primary targets (CEO Office first, core departments
 * immediately beside it) at the front of Aggregated Workbench while preserving
 * all unrelated existing items and strictly respecting WORKSPACE_AGGREGATE_MAX_ITEMS.
 */
export function pinOpcPrimaryTargets(
  existingItems: readonly WorkspaceAggregateItem[],
  opcTargets: readonly WorkspaceAggregateItemInput[],
  primaryRelayUrl?: string | null,
  maxItems = WORKSPACE_AGGREGATE_MAX_ITEMS,
): WorkspaceAggregateItem[] {
  const normalizedExisting = normalizeWorkspaceAggregateItems(existingItems, primaryRelayUrl);
  const existingByKey = new Map<string, WorkspaceAggregateItem>();
  for (const item of normalizedExisting) {
    existingByKey.set(
      workspaceAggregateItemKey(item.serverId, item.sessionName, item.relayUrl, primaryRelayUrl),
      item,
    );
  }

  const now = Date.now();
  const primary: WorkspaceAggregateItem[] = [];
  const primaryKeys = new Set<string>();
  for (const target of opcTargets) {
    const serverId = target.serverId?.trim() ?? '';
    const sessionName = target.sessionName?.trim() ?? '';
    if (!serverId || !sessionName) continue;
    const key = workspaceAggregateItemKey(serverId, sessionName, target.relayUrl, primaryRelayUrl);
    if (primaryKeys.has(key)) continue;
    primaryKeys.add(key);
    const prev = existingByKey.get(key);
    primary.push(
      prev
        ? {
            ...prev,
            ...(target.label?.trim() ? { label: target.label.trim() } : {}),
            ...(target.project?.trim() ? { project: target.project.trim() } : {}),
          }
        : {
            serverId,
            sessionName,
            ...(target.relayUrl?.trim() ? { relayUrl: target.relayUrl.trim() } : {}),
            ...(target.relayLabel?.trim() ? { relayLabel: target.relayLabel.trim() } : {}),
            ...(target.serverName?.trim() ? { serverName: target.serverName.trim() } : {}),
            ...(target.label?.trim() ? { label: target.label.trim() } : {}),
            ...(target.project?.trim() ? { project: target.project.trim() } : {}),
            ...(target.agentType?.trim() ? { agentType: target.agentType.trim() } : {}),
            addedAt: typeof target.addedAt === 'number' ? Math.trunc(target.addedAt) : now,
          },
    );
  }

  const remainder = normalizedExisting.filter((item) => {
    const key = workspaceAggregateItemKey(item.serverId, item.sessionName, item.relayUrl, primaryRelayUrl);
    return !primaryKeys.has(key);
  });

  if (maxItems <= 0) return [];
  // Preserve every pre-existing item first (both matched OPC targets and unrelated tabs),
  // and admit new OPC targets only into remaining capacity up to maxItems.
  const matchedExisting: WorkspaceAggregateItem[] = [];
  const newTargets: WorkspaceAggregateItem[] = [];
  for (const item of primary) {
    const key = workspaceAggregateItemKey(item.serverId, item.sessionName, item.relayUrl, primaryRelayUrl);
    if (existingByKey.has(key)) matchedExisting.push(item);
    else newTargets.push(item);
  }
  const keptExistingCount = Math.min(maxItems, matchedExisting.length + remainder.length);
  const newBudget = Math.max(0, maxItems - keptExistingCount);
  const allowedNewKeys = new Set(
    newTargets
      .slice(0, newBudget)
      .map((item) => workspaceAggregateItemKey(item.serverId, item.sessionName, item.relayUrl, primaryRelayUrl)),
  );
  const orderedPrimary = primary.filter((item) => {
    const key = workspaceAggregateItemKey(item.serverId, item.sessionName, item.relayUrl, primaryRelayUrl);
    return existingByKey.has(key) || allowedNewKeys.has(key);
  });
  return [...orderedPrimary, ...remainder].slice(0, maxItems);
}

export function readOpcBlueprintPref(rootUnitId?: string | null): string | null {
  try {
    const key = `${BLUEPRINT_PREF_PREFIX}${rootUnitId?.trim() || 'default'}`;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function saveOpcBlueprintPref(rootUnitId: string | null | undefined, blueprintId: string): void {
  try {
    const key = `${BLUEPRINT_PREF_PREFIX}${rootUnitId?.trim() || 'default'}`;
    localStorage.setItem(key, blueprintId);
  } catch {
    // Ignore storage errors.
  }
}

export function registerOpcAppBridge(bridge: OpcAppBridge | null): void {
  ensureCleanup();
  appBridge = bridge ?? {};
}

export function getOpcAppBridge(): OpcAppBridge {
  return appBridge;
}

export function requestOpenMcpWithQuery(query: string): void {
  ensureCleanup();
  seq += 1;
  const clean = query.trim();
  transientState = {
    ...transientState,
    pendingMcpQuery: { query: clean, token: seq },
  };
  emit();
  appBridge.openMcpSettings?.(clean);
}

export function consumePendingMcpQuery(token: number): void {
  if (transientState.pendingMcpQuery?.token !== token) return;
  transientState = { ...transientState, pendingMcpQuery: null };
  emit();
}

export function requestCeoPromptDraft(draft: {
  serverId?: string | null;
  sessionName?: string | null;
  prompt: string;
}): void {
  ensureCleanup();
  seq += 1;
  transientState = {
    ...transientState,
    pendingCeoDraft: {
      serverId: draft.serverId ?? null,
      sessionName: draft.sessionName ?? null,
      prompt: draft.prompt,
      token: seq,
    },
  };
  emit();
  if (draft.serverId && draft.sessionName) {
    appBridge.jumpToSession?.(draft.serverId, draft.sessionName);
  }
}

export function consumePendingCeoDraft(token: number): void {
  if (transientState.pendingCeoDraft?.token !== token) return;
  transientState = { ...transientState, pendingCeoDraft: null };
  emit();
}

export function notifySidebarGroupByOrgEnabled(): void {
  ensureCleanup();
  seq += 1;
  transientState = { ...transientState, sidebarGroupByOrgNonce: seq };
  emit();
}

export function notifyOpcAggregateChanged(): void {
  ensureCleanup();
  seq += 1;
  transientState = { ...transientState, aggregatePinVersion: seq };
  emit();
}

export function notifyOpcSkillsChanged(serverId: string | null | undefined): void {
  const clean = serverId?.trim();
  if (!clean) return;
  ensureCleanup();
  const prev = transientState.skillsVersionByServer[clean] ?? 0;
  transientState = {
    ...transientState,
    skillsVersionByServer: {
      ...transientState.skillsVersionByServer,
      [clean]: prev + 1,
    },
  };
  emit();
}

export function upsertOpcOwnerAlert(alert: OpcOwnerAlert): void {
  if (!alert.id.trim()) return;
  ensureCleanup();
  const next = transientState.ownerAlerts.filter((a) => a.id !== alert.id);
  next.unshift(alert);
  transientState = {
    ...transientState,
    ownerAlerts: next.slice(0, 50),
  };
  emit();
}

export function removeOpcOwnerAlert(id: string): void {
  if (!id.trim()) return;
  ensureCleanup();
  const next = transientState.ownerAlerts.filter((a) => a.id !== id);
  if (next.length === transientState.ownerAlerts.length) return;
  transientState = { ...transientState, ownerAlerts: next };
  emit();
}

export function useOpcHubTransientState(): OpcHubTransientState {
  const [snap, setSnap] = useState<OpcHubTransientState>(() => transientState);
  useEffect(() => {
    ensureCleanup();
    setSnap(transientState);
    const listener = () => setSnap(transientState);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return snap;
}

export function __resetOpcHubStoreForTests(): void {
  transientState = INITIAL_STATE;
  appBridge = {};
  seq = 0;
  listeners.clear();
}
