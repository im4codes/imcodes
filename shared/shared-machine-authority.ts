import { DAEMON_COMMAND_TYPES } from './daemon-command-types.js';
import { DAEMON_MSG } from './daemon-events.js';
import type { ShareTarget } from './tab-sharing.js';

/** Prefix for pure in-memory, server-stateful opaque turn grants (non-JWT, zero persistence). */
export const TURN_AUTHORITY_TOKEN_PREFIX = 'trg_' as const;
/** Capability negotiated in daemon.hello before the server mints pure-RAM turn grants for that link. */
export const TURN_AUTHORITY_REVOKE_CAPABILITY_V1 = 'turn_authority_revoke_v1' as const;
/** Server-minted delegated authority for device calls originating in a shared turn. */
export const SHARED_MACHINE_AUTHORITY_TYPE = 'shared-session-machine-authority' as const;
/** Server-minted authority for machine/account calls originating in a verified host owner turn. */
export const OWNER_MACHINE_AUTHORITY_TYPE = 'owner-session-machine-authority' as const;
export const SHARED_MACHINE_AUTHORITY_HEADER = 'x-imcodes-shared-machine-authority' as const;
export const SHARED_MACHINE_AUTHORITY_FIELD = 'sharedMachineAuthority' as const;
export const OWNER_MACHINE_AUTHORITY_FIELD = 'ownerMachineAuthority' as const;
export const SHARED_MACHINE_AUTHORITY_HOOK_PATH = '/shared-machine-authority' as const;
export const SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH = '/shared-machine-authority/refresh' as const;
/** Purpose marker sent only by cron MCP authority resolution so external-CLI turns can create restricted crons while keeping machine/alias hooks fail-closed. */
export const SHARED_MACHINE_AUTHORITY_CRON_PURPOSE = 'cron' as const;
export const SHARED_MACHINE_AUTHORITY_EXTERNAL_CLI_ACTOR_KIND = 'external_cli' as const;
export const CRON_RESTRICTED_ROUTE_SEGMENT = 'cron-restricted' as const;
export const CRON_RESTRICTED_ACTOR_HEADER = 'x-imcodes-cron-actor' as const;
export const CRON_RESTRICTED_ACTOR_EXTERNAL_CLI = 'external_cli' as const;
/** Hook response used when a stdio child still carries a pre-restart epoch. */
export const SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR = 'shared_machine_authority_stale_runtime' as const;
/** Server HTTP 403 `reason` when an opaque turn-authority grant (`trg_...`) is missing/expired/superseded (e.g. Server restart). */
export const TURN_AUTHORITY_INVALIDATED_REASON = 'turn_authority_invalidated' as const;
/** Explicit HTTP 403 `reason` when turn authority is present/verified or denied by live DB share/owner permissions (not restart invalidation). */
export const PERMISSION_DENIED_REASON = 'permission_denied' as const;
/** Explicit HTTP 403 `reason` when a shared/group-contributed daemon calls without required per-turn authority. */
export const SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON = 'shared_host_daemon_authority_required' as const;
/** Explicit HTTP 403 `reason` when a shared/group-contributed daemon attempts an account-wide or cross-host write. */
export const SHARED_HOST_SCOPE_FORBIDDEN_REASON = 'shared_host_scope_forbidden' as const;
/** Explicit HTTP 403 `reason` when daemon-scope rejects a turn grant token (invalid/expired/superseded). */
export const SHARED_MACHINE_AUTHORITY_INVALID_REASON = 'shared_machine_authority_invalid' as const;
/** Explicit HTTP 403 `reason` when cloud-docs rejects an invalid turn grant token. */
export const INVALID_SHARED_MACHINE_AUTHORITY_REASON = 'invalid_shared_machine_authority' as const;
/** Additive HTTP response header carrying explicit authority denial discriminator without altering strict JSON envelope schemas. */
export const AUTHORITY_DENIAL_HEADER = 'x-imcodes-authority-denial' as const;

export function isSharedMachineAuthorityInvalidationReason(reason: unknown): boolean {
  return reason === TURN_AUTHORITY_INVALIDATED_REASON;
}

export const SHARED_MACHINE_AUTHORITY_ACTOR_KIND = {
  OWNER: 'owner',
  PARTICIPANT: 'participant',
} as const;

export type SharedMachineAuthorityActorKind =
  (typeof SHARED_MACHINE_AUTHORITY_ACTOR_KIND)[keyof typeof SHARED_MACHINE_AUTHORITY_ACTOR_KIND];

/**
 * Browser commands that write into a PROCESS session's terminal or agent and are
 * not `session.send`. The server stamps `sharedActor` (+ a cached authority
 * token) on a participant's copy of these, so the daemon binds the participant
 * context exactly as it does for a stamped send. An interactive host owner
 * socket receives `OWNER_MACHINE_AUTHORITY_FIELD` via the same command class.
 */
export const SHARE_PROCESS_INPUT_COMMANDS: ReadonlySet<string> = new Set([DAEMON_COMMAND_TYPES.SESSION_INPUT]);

/** Who fed a process session, as recorded by the daemon's per-session authority window. */
export const SHARED_MACHINE_ACTIVITY_KIND = { OWNER: 'owner', PARTICIPANT: 'participant' } as const;
export type SharedMachineActivity =
  | { kind: typeof SHARED_MACHINE_ACTIVITY_KIND.OWNER; authority?: string | undefined }
  | { kind: typeof SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT; actorUserId: string; authority?: string | undefined };

export interface SharedMachineAuthorityClaims {
  type: typeof SHARED_MACHINE_AUTHORITY_TYPE;
  sub: string;
  sourceServerId: string;
  sessionName: string;
  projectName: string;
  shareTarget: ShareTarget;
  actionId: string;
  rootSessionName?: string;
  ownerUserId?: string;
}

export interface OwnerMachineAuthorityClaims {
  type: typeof OWNER_MACHINE_AUTHORITY_TYPE;
  sub: string;
  sourceServerId: string;
  sessionName: string;
  projectName: string;
  actionId: string;
  rootSessionName?: string;
}

export interface TurnAuthorityRevokeMessage {
  type: typeof DAEMON_MSG.TURN_AUTHORITY_REVOKE;
  rootSessionName: string;
  tokenHash: string;
}

export function isTurnAuthorityRevokeMessage(raw: unknown): raw is TurnAuthorityRevokeMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const msg = raw as Record<string, unknown>;
  return msg.type === DAEMON_MSG.TURN_AUTHORITY_REVOKE
    && typeof msg.rootSessionName === 'string' && msg.rootSessionName.length > 0 && msg.rootSessionName.length <= 256
    && typeof msg.tokenHash === 'string' && /^[a-f0-9]{64}$/i.test(msg.tokenHash);
}

export interface TurnAuthorityRefreshRequestMessage {
  type: typeof DAEMON_MSG.TURN_AUTHORITY_REFRESH;
  requestId: string;
  sessionName: string;
  rootSessionName?: string;
  staleTokenHash?: string;
}

export interface TurnAuthorityRefreshResponseMessage {
  type: typeof DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK;
  requestId: string;
  ok: boolean;
  mode?: 'trg' | 'absent_owner';
  authority?: string;
  reason?: string;
}

export function isTurnAuthorityRefreshRequestMessage(raw: unknown): raw is TurnAuthorityRefreshRequestMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== DAEMON_MSG.TURN_AUTHORITY_REFRESH) return false;
  if (typeof msg.requestId !== 'string' || msg.requestId.length === 0 || msg.requestId.length > 128) return false;
  if (typeof msg.sessionName !== 'string' || msg.sessionName.length === 0 || msg.sessionName.length > 256) return false;
  if (
    msg.rootSessionName !== undefined
    && (typeof msg.rootSessionName !== 'string' || msg.rootSessionName.length === 0 || msg.rootSessionName.length > 256)
  ) return false;
  if (
    msg.staleTokenHash !== undefined
    && (typeof msg.staleTokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(msg.staleTokenHash))
  ) return false;
  return true;
}

export function isTurnAuthorityRefreshResponseMessage(raw: unknown): raw is TurnAuthorityRefreshResponseMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== DAEMON_MSG.TURN_AUTHORITY_REFRESH_ACK) return false;
  if (typeof msg.requestId !== 'string' || msg.requestId.length === 0 || msg.requestId.length > 128) return false;
  if (typeof msg.ok !== 'boolean') return false;
  if (msg.mode !== undefined && msg.mode !== 'trg' && msg.mode !== 'absent_owner') return false;
  if (msg.authority !== undefined && typeof msg.authority !== 'string') return false;
  if (msg.reason !== undefined && typeof msg.reason !== 'string') return false;
  return true;
}
