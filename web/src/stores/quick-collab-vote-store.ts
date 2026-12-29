/**
 * Fine-grained external store for live Quick-Collab group vote updates.
 * Keeps real-time WS vote updates out of App() root state and scoped per auth/relay/server.
 */
import { useEffect, useState } from 'preact/hooks';
import {
  normalizeQuickCollabVoteRecord,
  shouldAcceptQuickCollabVoteSnapshot,
  type QuickCollabVoteRecord,
} from '@shared/quick-collab-votes.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './auth-scope.js';

export interface QuickCollabVoteScope {
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverId?: string | null;
}

const voteUpdates = new Map<string, QuickCollabVoteRecord>();
const voteListeners = new Map<string, Set<() => void>>();
let cleanupRegistered = false;

function ensureVoteCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    voteUpdates.clear();
    for (const listeners of voteListeners.values()) {
      for (const listener of [...listeners]) listener();
    }
  });
}

function voteStoreKey(voteId: string, scope?: QuickCollabVoteScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.relayOrigin, scope?.accountUserId);
  const srv = scope?.serverId?.trim() ?? '';
  return `${authKey}\0${srv}\0${voteId}`;
}

export function setQuickCollabVoteUpdate(
  vote: QuickCollabVoteRecord | null | undefined,
  scope?: QuickCollabVoteScope,
): void {
  ensureVoteCleanup();
  if (!vote || typeof vote.id !== 'string' || !vote.id.trim()) return;
  const normalized = normalizeQuickCollabVoteRecord(vote);
  const resolvedScope: QuickCollabVoteScope = {
    ...scope,
    serverId: scope?.serverId ?? normalized.hostServerId,
  };
  const key = voteStoreKey(normalized.id, resolvedScope);
  const existing = voteUpdates.get(key);
  if (!shouldAcceptQuickCollabVoteSnapshot(existing, normalized)) return;
  voteUpdates.set(key, normalized);
  const listeners = voteListeners.get(key);
  if (listeners) {
    for (const listener of [...listeners]) listener();
  }
}

export function getQuickCollabVoteUpdate(
  voteId: string | null | undefined,
  scope?: QuickCollabVoteScope,
): QuickCollabVoteRecord | null {
  ensureVoteCleanup();
  if (!voteId) return null;
  return voteUpdates.get(voteStoreKey(voteId, scope)) ?? null;
}

export function useQuickCollabVoteUpdate(
  voteId: string | undefined,
  scope?: QuickCollabVoteScope,
): QuickCollabVoteRecord | null {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const serverId = scope?.serverId ?? null;
  const [liveVote, setLiveVote] = useState<QuickCollabVoteRecord | null>(() => (
    getQuickCollabVoteUpdate(voteId, { relayOrigin, accountUserId, serverId })
  ));
  useEffect(() => {
    const resolvedScope = { relayOrigin, accountUserId, serverId };
    setLiveVote(getQuickCollabVoteUpdate(voteId, resolvedScope));
    if (!voteId) return undefined;
    ensureVoteCleanup();
    const key = voteStoreKey(voteId, resolvedScope);
    let listeners = voteListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      voteListeners.set(key, listeners);
    }
    const listener = () => {
      setLiveVote(voteUpdates.get(key) ?? null);
    };
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) voteListeners.delete(key);
    };
  }, [voteId, relayOrigin, accountUserId, serverId]);
  return liveVote;
}

export function __resetQuickCollabVoteStoreForTests(): void {
  voteUpdates.clear();
  for (const listeners of voteListeners.values()) {
    for (const listener of [...listeners]) listener();
  }
}
