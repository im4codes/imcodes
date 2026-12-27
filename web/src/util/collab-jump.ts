import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { isValidImcodesSessionName } from '@shared/session-scope.js';
import { isSubSessionName } from '../session-list-merge.js';

export interface CollabJumpDeps {
  servers: readonly { id: string }[];
  isAggregateViewActive?: boolean;
  trySelectAggregateTab?: (targetServerId: string, targetSession: string) => boolean;
  canResolveAggregateServer?: (targetServerId: string) => boolean;
  navigateToTargetServerAndSession: (
    targetServerId?: string | null,
    targetSession?: string | null,
    options?: { preferWorkspaceAggregate?: boolean; requirePinnedParent?: boolean },
  ) => void;
  notifyUnavailable: (serverDisplayName: string) => void;
}

/**
 * Validate target server availability and navigate to the peer conversation.
 * When already in Aggregate Workspace, prefer switching to an existing matching
 * aggregate tab (or resolving a sub-session under its explicitly pinned parent)
 * before falling back to single-server navigation.
 */
export function dispatchCollabJump(target: CollabJumpTarget, deps: CollabJumpDeps): boolean {
  const targetServerId = typeof target.serverId === 'string' ? target.serverId.trim() : '';
  if (!targetServerId) return false;
  const rawSession = typeof target.sessionName === 'string' ? target.sessionName.trim() : '';
  const targetSession = rawSession && isValidImcodesSessionName(rawSession)
    ? rawSession
    : null;
  const inAggregate = Boolean(deps.isAggregateViewActive);
  const knownServer = deps.servers.some((s) => s.id === targetServerId);

  if (inAggregate && targetSession && !isSubSessionName(targetSession)) {
    if (deps.trySelectAggregateTab?.(targetServerId, targetSession)) {
      return true;
    }
    if (!knownServer) {
      deps.notifyUnavailable(target.serverName?.trim() || targetServerId);
      return false;
    }
    deps.navigateToTargetServerAndSession(targetServerId, targetSession);
    return true;
  }

  if (inAggregate && targetSession && isSubSessionName(targetSession)) {
    if (!knownServer && !deps.canResolveAggregateServer?.(targetServerId)) {
      deps.notifyUnavailable(target.serverName?.trim() || targetServerId);
      return false;
    }
    deps.navigateToTargetServerAndSession(targetServerId, targetSession, {
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    });
    return true;
  }

  if (!knownServer) {
    deps.notifyUnavailable(target.serverName?.trim() || targetServerId);
    return false;
  }

  deps.navigateToTargetServerAndSession(targetServerId, targetSession);
  return true;
}
