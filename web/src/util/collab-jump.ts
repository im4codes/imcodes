import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { isValidImcodesSessionName } from '@shared/session-scope.js';

export interface CollabJumpDeps {
  servers: readonly { id: string }[];
  navigateToTargetServerAndSession: (targetServerId?: string | null, targetSession?: string | null) => void;
  notifyUnavailable: (serverDisplayName: string) => void;
}

/**
 * Validate target server availability and navigate directly to the peer server's
 * conversation via `navigateToTargetServerAndSession`, or report unavailability safely.
 */
export function dispatchCollabJump(target: CollabJumpTarget, deps: CollabJumpDeps): boolean {
  const targetServerId = typeof target.serverId === 'string' ? target.serverId.trim() : '';
  if (!targetServerId) return false;
  const knownServer = deps.servers.some((s) => s.id === targetServerId);
  if (!knownServer) {
    deps.notifyUnavailable(target.serverName?.trim() || targetServerId);
    return false;
  }
  const rawSession = typeof target.sessionName === 'string' ? target.sessionName.trim() : '';
  const targetSession = rawSession && isValidImcodesSessionName(rawSession)
    ? rawSession
    : null;
  deps.navigateToTargetServerAndSession(targetServerId, targetSession);
  return true;
}
