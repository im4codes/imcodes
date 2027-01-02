import { useEffect, useState } from 'preact/hooks';
import type { ImportantMemoryScopeType } from '@shared/important-memory.js';
import type { KnowledgeMountTargetType } from '@shared/knowledge-mounts.js';
import { registerAuthScopedCleanup } from '../../stores/auth-scope.js';

export type MemoryCenterTab = 'important' | 'knowledge' | 'identity' | 'history';

export interface PendingKnowledgeMountTarget {
  targetType: KnowledgeMountTargetType;
  targetId: string;
  targetName?: string;
}

export interface MemoryCenterOpenOptions {
  tab?: MemoryCenterTab;
  scopeType?: ImportantMemoryScopeType;
  scopeId?: string;
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  orgUnitId?: string | null;
  orgUnitIds?: readonly string[];
  focusMemoryId?: string | null;
  serverId?: string | null;
  sharedSession?: boolean;
  accountUserId?: string | null;
  identityTokens?: number;
  pendingMountTarget?: PendingKnowledgeMountTarget | null;
}

export interface MemoryCenterState {
  open: boolean;
  tab: MemoryCenterTab;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  projectKey: string | null;
  canonicalProjectKey: string | null;
  sessionName: string | null;
  parentSession: string | null;
  orgUnitId: string | null;
  orgUnitIds: string[];
  focusMemoryId: string | null;
  serverId: string | null;
  sharedSession: boolean;
  accountUserId: string | null;
  identityTokens: number;
  pendingMountTarget: PendingKnowledgeMountTarget | null;
}

const DEFAULT_STATE: MemoryCenterState = {
  open: false,
  tab: 'important',
  scopeType: 'project',
  scopeId: '',
  projectKey: null,
  canonicalProjectKey: null,
  sessionName: null,
  parentSession: null,
  orgUnitId: null,
  orgUnitIds: [],
  focusMemoryId: null,
  serverId: null,
  sharedSession: false,
  accountUserId: null,
  identityTokens: 0,
  pendingMountTarget: null,
};

let currentState: MemoryCenterState = DEFAULT_STATE;
const listeners = new Set<() => void>();
let cleanupRegistered = false;

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    clearMemoryCenterState();
  });
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function getMemoryCenterState(): MemoryCenterState {
  ensureCleanupRegistered();
  return currentState;
}

export function openMemoryCenterPanel(options: MemoryCenterOpenOptions = {}): void {
  ensureCleanupRegistered();
  const projectKey = options.projectKey?.trim() || null;
  const orgUnitId = options.orgUnitId?.trim() || null;
  const sharedSession = Boolean(options.sharedSession);
  const requestedScope: ImportantMemoryScopeType = options.scopeType
    ?? (projectKey ? 'project' : orgUnitId ? 'org_unit' : 'user');
  const scopeType: ImportantMemoryScopeType = sharedSession && requestedScope === 'user'
    ? (projectKey ? 'project' : 'org_unit')
    : requestedScope;
  const scopeId = options.scopeId !== undefined && !(sharedSession && requestedScope === 'user')
    ? options.scopeId
    : scopeType === 'project'
      ? (projectKey ?? '')
      : scopeType === 'org_unit'
        ? (orgUnitId ?? '')
        : '';
  currentState = {
    open: true,
    tab: options.tab ?? 'important',
    scopeType,
    scopeId,
    projectKey,
    canonicalProjectKey: options.canonicalProjectKey?.trim() || null,
    sessionName: options.sessionName?.trim() || null,
    parentSession: options.parentSession?.trim() || null,
    orgUnitId,
    orgUnitIds: options.orgUnitIds ? [...options.orgUnitIds] : (orgUnitId ? [orgUnitId] : []),
    focusMemoryId: options.focusMemoryId ?? null,
    serverId: options.serverId ?? null,
    sharedSession,
    accountUserId: options.accountUserId?.trim() || null,
    identityTokens: Number.isFinite(options.identityTokens) && (options.identityTokens ?? 0) > 0
      ? Math.trunc(options.identityTokens!)
      : 0,
    pendingMountTarget: options.pendingMountTarget ?? null,
  };
  emit();
}

export function consumePendingMountTarget(): void {
  if (!currentState.pendingMountTarget) return;
  currentState = { ...currentState, pendingMountTarget: null };
  emit();
}

export function consumeFocusMemoryId(): void {
  if (!currentState.focusMemoryId) return;
  currentState = { ...currentState, focusMemoryId: null };
  emit();
}

export function closeMemoryCenterPanel(): void {
  if (!currentState.open) return;
  currentState = { ...currentState, open: false, focusMemoryId: null, pendingMountTarget: null };
  emit();
}

export function clearMemoryCenterState(): void {
  if (currentState === DEFAULT_STATE) return;
  currentState = DEFAULT_STATE;
  emit();
}

export function useMemoryCenterState(): MemoryCenterState {
  ensureCleanupRegistered();
  const [state, setState] = useState<MemoryCenterState>(currentState);
  useEffect(() => {
    const sync = () => setState(currentState);
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return state;
}

/**
 * Minimal open-only selector so parent dialogs (e.g. SessionSettingsDialog)
 * only re-render when the Memory Center opens or closes, not on tab/filter changes.
 */
export function useMemoryCenterOpen(): boolean {
  ensureCleanupRegistered();
  const [open, setOpen] = useState<boolean>(currentState.open);
  useEffect(() => {
    const sync = () => setOpen(currentState.open);
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return open;
}
