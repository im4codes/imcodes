/**
 * Lightweight external store bridging the standalone OPC 2.0 Hub modal with
 * existing App() surfaces (Aggregated Workbench pinning, session jumping,
 * MCP settings pre-fill, CEO starter prompt handoff, and optional enterprise
 * console navigation) without prop-drilling or root useState churn.
 */
import { useEffect, useState } from 'preact/hooks';
import type { WorkspaceAggregateItemInput } from '../workspace-aggregate.js';
import { registerAuthScopedCleanup } from './auth-scope.js';

export interface OpcAppBridge {
  pinTargetsToAggregate?: (items: readonly WorkspaceAggregateItemInput[], activateView?: boolean) => void;
  jumpToSession?: (serverId: string, sessionName: string) => void;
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

export interface OpcHubTransientState {
  pendingMcpQuery: PendingMcpQuery | null;
  pendingCeoDraft: PendingCeoDraft | null;
  sidebarGroupByOrgNonce: number;
}

const INITIAL_STATE: OpcHubTransientState = Object.freeze({
  pendingMcpQuery: null,
  pendingCeoDraft: null,
  sidebarGroupByOrgNonce: 0,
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
