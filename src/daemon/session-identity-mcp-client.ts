/**
 * Local-first identity client used by the MCP tools (memory-mcp-tools.ts)
 * and the sync/apply paths. All three scopes read and write the daemon's own
 * local store (session-identity-local-store.ts) directly -- never HTTP to
 * the server (owner rule, tsk_cd_identity_daemon_storage: the daemon must
 * never call the server over HTTP for identity). A local write reports
 * itself to the server over the daemon's existing WS connection in the
 * background (see session-identity-local-store.ts's report sender); this
 * client never waits on that report to complete a get/set/clear.
 */
import {
  SESSION_IDENTITY_SCOPES,
  sessionIdentityLocalProjectOverrideKey,
  sessionIdentitySessionKey,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import {
  SessionIdentityGuardError,
  SessionIdentityRevisionConflictError,
  getLocalSessionIdentityProfile,
  getLocalSessionIdentityProfileStrict,
  listLocalSessionIdentityProfiles,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfileWithSyncMeta,
  type LocalIdentityProfileWithSyncMeta,
} from './session-identity-local-store.js';
import {
  SESSION_IDENTITY_GUARD_ERROR,
  type SessionIdentityInternalManagedBlock,
  type SessionIdentitySetMode,
} from '../../shared/session-identity-guard.js';

export interface SessionIdentityEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

/** Kept only so existing callers/tests that pass a serverId hint still compile; no request is ever made. */
export interface SessionIdentityClientOptions {
  endpoint?: SessionIdentityEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Failure = {
  status: 'error';
  reason: MCPErrorReason;
  message: string;
  code?: string;
  currentContentHash?: string | null;
  missingUnitPreviews?: string[];
};
export type IdentityGetResult = { status: 'ok'; profile: SessionIdentityProfile | null } | Failure;
export type IdentityWriteResult = {
  status: 'ok';
  profile: SessionIdentityProfile;
  cloudSynced?: boolean;
  previousHistoryId?: number;
} | Failure;
export type IdentityDeleteResult = { status: 'ok'; deleted: boolean; cloudSynced?: boolean } | Failure;
export type IdentityListResult = {
  status: 'ok';
  serverId: string;
  profiles: SessionIdentityProfile[];
  truncated: boolean;
} | Failure;

function failure(
  reason: MCPErrorReason,
  message: string,
  extra?: { code?: string; currentContentHash?: string | null; missingUnitPreviews?: string[] },
): Failure {
  return {
    status: 'error',
    reason,
    message: sanitizeMcpErrorMessage(message),
    ...(extra?.code ? { code: extra.code } : {}),
    ...(extra?.currentContentHash !== undefined ? { currentContentHash: extra.currentContentHash } : {}),
    ...(extra?.missingUnitPreviews && extra.missingUnitPreviews.length > 0 ? { missingUnitPreviews: extra.missingUnitPreviews } : {}),
  };
}

function mapIdentityError(err: unknown, fallbackReason: MCPErrorReason): Failure {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof SessionIdentityGuardError) {
    const reason = err.code === SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT
      ? MCP_ERROR_REASONS.REVISION_CONFLICT
      : (err.code === SESSION_IDENTITY_GUARD_ERROR.CLOUD_SYNC_UNAVAILABLE
          ? MCP_ERROR_REASONS.TARGET_UNAVAILABLE
          : MCP_ERROR_REASONS.VALIDATION_FAILED);
    return failure(reason, message, {
      code: err.code,
      currentContentHash: err.currentContentHash,
      missingUnitPreviews: err.missingUnitPreviews,
    });
  }
  const reason = err instanceof SessionIdentityRevisionConflictError
    ? MCP_ERROR_REASONS.REVISION_CONFLICT
    : fallbackReason;
  return failure(reason, message);
}

async function resolveServerId(options: SessionIdentityClientOptions): Promise<string> {
  if (options.endpoint?.serverId) return options.endpoint.serverId;
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    return (await loadCredentials())?.serverId ?? '';
  } catch {
    return '';
  }
}

export async function getSessionIdentityProfile(
  scope: SessionIdentityScope,
  scopeKey: string,
  _options: SessionIdentityClientOptions = {},
): Promise<IdentityGetResult> {
  try {
    return { status: 'ok', profile: await getLocalSessionIdentityProfileStrict(scope, scopeKey) };
  } catch (err) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  }
}

export async function listSessionIdentityProfiles(
  options: SessionIdentityClientOptions = {},
): Promise<IdentityListResult> {
  try {
    const profiles = await listLocalSessionIdentityProfiles();
    return { status: 'ok', serverId: await resolveServerId(options), profiles, truncated: false };
  } catch (err) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  }
}

export async function setSessionIdentityProfile(
  input: {
    scope: SessionIdentityScope;
    scopeKey: string;
    content: string;
    expectedRevision?: number | null;
    expectedContentHash?: string | null;
    sourceFile?: string;
    addRules?: string[];
    mode?: SessionIdentitySetMode;
    changeSummary?: string;
    changeReason?: string;
    keptSummary?: string;
    removedSummary?: string;
    requireReflection?: boolean;
    requireBaseHashIfNonEmpty?: boolean;
    internalManagedBlock?: SessionIdentityInternalManagedBlock;
    reportTimeoutMs?: number;
  },
  _options: SessionIdentityClientOptions = {},
): Promise<IdentityWriteResult> {
  try {
    const saved: LocalIdentityProfileWithSyncMeta = await putLocalSessionIdentityProfile({
      scope: input.scope,
      scopeKey: input.scopeKey,
      content: input.content,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.expectedContentHash !== undefined ? { expectedContentHash: input.expectedContentHash } : {}),
      source: 'mcp',
      sourceFile: input.sourceFile,
      ...(input.addRules ? { addRules: input.addRules } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.changeSummary ? { changeSummary: input.changeSummary } : {}),
      ...(input.changeReason ? { changeReason: input.changeReason } : {}),
      ...(input.keptSummary ? { keptSummary: input.keptSummary } : {}),
      ...(input.removedSummary ? { removedSummary: input.removedSummary } : {}),
      ...(input.requireReflection !== undefined ? { requireReflection: input.requireReflection } : {}),
      ...(input.requireBaseHashIfNonEmpty !== undefined ? { requireBaseHashIfNonEmpty: input.requireBaseHashIfNonEmpty } : {}),
      ...(input.internalManagedBlock ? { internalManagedBlock: input.internalManagedBlock } : {}),
      ...(input.reportTimeoutMs !== undefined ? { reportTimeoutMs: input.reportTimeoutMs } : {}),
    });
    const { cloudSynced, previousHistoryId, ...profile } = saved;
    return {
      status: 'ok',
      profile,
      ...(cloudSynced !== undefined ? { cloudSynced } : {}),
      ...(previousHistoryId !== undefined ? { previousHistoryId } : {}),
    };
  } catch (err) {
    return mapIdentityError(err, MCP_ERROR_REASONS.VALIDATION_FAILED);
  }
}

export async function clearSessionIdentityProfile(
  scope: SessionIdentityScope,
  scopeKey: string,
  expectedRevision?: number | null,
  _options: SessionIdentityClientOptions = {},
  expectedContentHash?: string | null,
  extra?: {
    internalManagedBlock?: SessionIdentityInternalManagedBlock;
    clearReason?: string;
    previousContentReview?: string;
    reportTimeoutMs?: number;
  },
): Promise<IdentityDeleteResult> {
  try {
    // Legacy callers pass an ignored 3rd positional `expectedRevision` from the
    // retired HTTP protocol; enforce strict local CAS only when callers opt in
    // by supplying `expectedContentHash` alongside `expectedRevision`.
    const enforceCas = expectedContentHash !== undefined;
    const result = await removeLocalSessionIdentityProfileWithSyncMeta(scope, scopeKey, {
      ...(enforceCas
        ? {
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(expectedContentHash !== undefined ? { expectedContentHash } : {}),
          }
        : {}),
      source: 'mcp',
      ...(extra?.internalManagedBlock ? { internalManagedBlock: extra.internalManagedBlock } : {}),
      ...(extra?.clearReason ? { clearReason: extra.clearReason } : {}),
      ...(extra?.previousContentReview ? { previousContentReview: extra.previousContentReview } : {}),
      ...(extra?.reportTimeoutMs !== undefined ? { reportTimeoutMs: extra.reportTimeoutMs } : {}),
    });
    return {
      status: 'ok',
      deleted: result.deleted,
      ...(result.cloudSynced !== undefined ? { cloudSynced: result.cloudSynced } : {}),
    };
  } catch (err) {
    return mapIdentityError(err, MCP_ERROR_REASONS.INTERNAL_ERROR);
  }
}

export async function getEffectiveSessionIdentityProfiles(
  input: { projectKey: string; sessionKey?: string; sessionName?: string; pairKey?: string },
  options: SessionIdentityClientOptions = {},
): Promise<{ status: 'ok'; serverId: string; profiles: SessionIdentityProfile[] } | Failure> {
  const serverId = await resolveServerId(options);
  const sessionKey = input.sessionName
    ? sessionIdentitySessionKey(serverId, input.sessionName)
    : input.sessionKey ?? '';
  try {
    const overrideKey = serverId && input.projectKey
      ? sessionIdentityLocalProjectOverrideKey(serverId, input.projectKey)
      : '';
    const [userProfile, projectOverrideProfile, syncedProjectProfile, pairProfile, sessionProfile] = await Promise.all([
      getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.USER, ''),
      overrideKey ? getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, overrideKey) : Promise.resolve(null),
      input.projectKey ? getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, input.projectKey) : Promise.resolve(null),
      input.pairKey ? getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, input.pairKey) : Promise.resolve(null),
      sessionKey ? getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.SESSION, sessionKey) : Promise.resolve(null),
    ]);
    const projectProfile = projectOverrideProfile ?? syncedProjectProfile;
    return {
      status: 'ok',
      serverId,
      profiles: [userProfile, projectProfile, pairProfile, sessionProfile].flatMap((profile) => (profile ? [profile] : [])),
    };
  } catch (err) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  }
}
