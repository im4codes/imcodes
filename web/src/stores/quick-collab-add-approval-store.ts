/**
 * Fine-grained external store for live Quick-Collab external-session approval updates.
 * Keeps real-time WS approval updates out of App() root state and scoped per auth/relay/server.
 */
import { useEffect, useState } from 'preact/hooks';
import {
  shouldAcceptQuickCollabAddApprovalSnapshot,
  type QuickCollabAddApprovalRecord,
} from '@shared/quick-collab-approvals.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './auth-scope.js';

export interface QuickCollabAddApprovalScope {
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
}

const approvalUpdates = new Map<string, QuickCollabAddApprovalRecord>();
const approvalListeners = new Map<string, Set<() => void>>();
let cleanupRegistered = false;

function ensureApprovalCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    approvalUpdates.clear();
    for (const listeners of approvalListeners.values()) {
      for (const listener of [...listeners]) listener();
    }
  });
}

function approvalStoreKey(approvalId: string, scope?: QuickCollabAddApprovalScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const srv = scope?.serverId?.trim() ?? '';
  return `${authKey}\0${srv}\0${approvalId}`;
}

export function setQuickCollabAddApprovalUpdate(
  approval: QuickCollabAddApprovalRecord | null | undefined,
  scope?: QuickCollabAddApprovalScope,
): void {
  ensureApprovalCleanup();
  if (!approval || typeof approval.id !== 'string' || !approval.id.trim()) return;
  const resolvedScope: QuickCollabAddApprovalScope = {
    ...scope,
    serverId: scope?.serverId ?? approval.hostServerId,
  };
  const key = approvalStoreKey(approval.id, resolvedScope);
  const existing = approvalUpdates.get(key);
  if (!shouldAcceptQuickCollabAddApprovalSnapshot(existing, approval)) return;
  approvalUpdates.set(key, approval);
  const listeners = approvalListeners.get(key);
  if (listeners) {
    for (const listener of [...listeners]) listener();
  }
}

export function getQuickCollabAddApprovalUpdate(
  approvalId: string | null | undefined,
  scope?: QuickCollabAddApprovalScope,
): QuickCollabAddApprovalRecord | null {
  ensureApprovalCleanup();
  if (!approvalId) return null;
  return approvalUpdates.get(approvalStoreKey(approvalId, scope)) ?? null;
}

export function useQuickCollabAddApprovalUpdate(
  approvalId: string | undefined,
  scope?: QuickCollabAddApprovalScope,
): QuickCollabAddApprovalRecord | null {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [liveApproval, setLiveApproval] = useState<QuickCollabAddApprovalRecord | null>(() => (
    getQuickCollabAddApprovalUpdate(approvalId, { relayOrigin, accountUserId, serverId })
  ));
  useEffect(() => {
    const resolvedScope = { relayOrigin, accountUserId, serverId };
    setLiveApproval(getQuickCollabAddApprovalUpdate(approvalId, resolvedScope));
    if (!approvalId) return undefined;
    ensureApprovalCleanup();
    const key = approvalStoreKey(approvalId, resolvedScope);
    let listeners = approvalListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      approvalListeners.set(key, listeners);
    }
    const listener = () => {
      setLiveApproval(approvalUpdates.get(key) ?? null);
    };
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) approvalListeners.delete(key);
    };
  }, [approvalId, relayOrigin, accountUserId, serverId]);
  return liveApproval;
}

export function __resetQuickCollabAddApprovalStoreForTests(): void {
  approvalUpdates.clear();
  for (const listeners of approvalListeners.values()) {
    for (const listener of [...listeners]) listener();
  }
}
