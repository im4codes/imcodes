import { isRawCommandSessionAgentType } from '../../shared/agent-types.js';
import { isExecutionClone } from '../../shared/execution-clone.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { resolveEffectiveProjectName, type SessionScopeRecord } from '../../shared/session-scope.js';

export const CRON_MAIN_ROLE_PATTERN = /^(brain|w\d+)$/;
const MAIN_SESSION_PATTERN = /^deck_(.+)_(brain|w\d+)$/;
export const CRON_SUB_SESSION_PATTERN = /^deck_sub_[a-zA-Z0-9_-]+$/;

export interface CronTargetSessionRecord extends SessionScopeRecord {
  role?: string;
  agentType?: string;
  executionCloneMetadata?: { kind?: unknown } | null;
}

/**
 * Determine a main session record's role (`brain` / `w<number>`), or `null` if it
 * represents a sub-session. Checks `deck_<effectiveProject>_<role>` first, keeps
 * orphaned/legacy `deck_sub_*` records (without `parentSession`) classified as
 * sub-sessions, and falls back to explicit `role` or `MAIN_SESSION_PATTERN` for
 * sanitized/custom main-session prefixes (e.g. hyphenated or non-ASCII projects).
 */
export function getCronMainSessionRole(
  session: CronTargetSessionRecord,
  sessions: readonly CronTargetSessionRecord[],
): string | null {
  if (session.parentSession) return null;
  const effProj = resolveEffectiveProjectName(session, sessions);
  const prefix = `deck_${effProj}_`;
  if (session.name.startsWith(prefix)) {
    const suffix = session.name.slice(prefix.length);
    if (CRON_MAIN_ROLE_PATTERN.test(suffix)) return suffix;
  }
  if (CRON_SUB_SESSION_PATTERN.test(session.name)) return null;
  const explicitRole = session.role?.trim();
  if (explicitRole && CRON_MAIN_ROLE_PATTERN.test(explicitRole)) return explicitRole;
  const parsed = MAIN_SESSION_PATTERN.exec(session.name);
  return parsed?.[2] && CRON_MAIN_ROLE_PATTERN.test(parsed[2]) ? parsed[2] : null;
}

/**
 * Check whether a session belongs to `projectName`. When its parent record is
 * present in `sessions`, trust `resolveEffectiveProjectName` (supports parents
 * with sanitized/custom prefixes). When the parent record is missing, fail
 * closed by default (required for exact-target delivery); callers explicitly
 * opting into legacy missing-parent compatibility must match the full canonical
 * `deck_<projectName>_<role>` name instead of a bare prefix.
 */
export function cronSessionBelongsToProject(
  session: CronTargetSessionRecord,
  projectName: string,
  sessions: readonly CronTargetSessionRecord[],
  options?: { allowMissingParentCanonicalMatch?: boolean },
): boolean {
  if (!session.parentSession) {
    return resolveEffectiveProjectName(session, sessions) === projectName;
  }
  const parent = sessions.find((candidate) => candidate.name === session.parentSession);
  if (parent) {
    return resolveEffectiveProjectName(session, sessions) === projectName;
  }
  if (!options?.allowMissingParentCanonicalMatch) {
    return false;
  }
  const expectedPrefix = `deck_${projectName}_`;
  if (!session.parentSession.startsWith(expectedPrefix)) {
    return false;
  }
  const roleSuffix = session.parentSession.slice(expectedPrefix.length);
  return CRON_MAIN_ROLE_PATTERN.test(roleSuffix);
}

export type CronMainSessionLookupResult<T extends CronTargetSessionRecord> =
  | { ok: true; session: T | null }
  | { ok: false; reason: 'ambiguous'; matches: string[] };

/**
 * Locate the unique main session for `(projectName, targetRole)`.
 * Uses the canonical `deck_<project>_<role>` fast path first; when absent,
 * scans `sessions` for same-effective-project non-clone main sessions with that
 * role and fails closed when multiple records match.
 */
export function findCronMainSession<T extends CronTargetSessionRecord>(
  projectName: string,
  targetRole: string,
  sessions: readonly T[],
  fastLookup?: (canonicalName: string) => T | undefined,
): CronMainSessionLookupResult<T> {
  const canonicalName = `deck_${projectName}_${targetRole}`;
  const fast = fastLookup ? fastLookup(canonicalName) : sessions.find((candidate) => candidate.name === canonicalName);
  if (fast) {
    return { ok: true, session: fast };
  }
  const matches = sessions.filter((candidate) => (
    !candidate.parentSession
    && !isExecutionClone(candidate)
    && resolveEffectiveProjectName(candidate, sessions) === projectName
    && getCronMainSessionRole(candidate, sessions) === targetRole
  ));
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous', matches: matches.map((candidate) => candidate.name) };
  }
  return { ok: true, session: matches[0] ?? null };
}

export interface ResolveCronTargetInput {
  projectName: string;
  targetRole?: string;
  hasTargetSessionName: boolean;
  targetSessionName?: unknown;
  actionType?: string;
  hasPreCheck?: boolean;
  isParticipantTurn?: boolean;
  sessions: readonly CronTargetSessionRecord[];
  /** Existing job target when called from cron_update (for inherited-target safety checks). */
  existingTarget?: { targetRole: string; targetSessionName: string | null };
  /** Whether omitted targetSessionName defaults to null (create) or undefined (update). */
  isCreate: boolean;
}

export type ResolveCronTargetResult =
  | { ok: true; targetRole: string | undefined; targetSessionName: string | null | undefined }
  | { ok: false; reason: MCPErrorReason; message: string };

function validateResolvedSession(
  targetSession: CronTargetSessionRecord,
  sessions: readonly CronTargetSessionRecord[],
  projectName: string,
  actionType?: string,
): { ok: true } | { ok: false; reason: MCPErrorReason; message: string } {
  if (resolveEffectiveProjectName(targetSession, sessions) !== projectName) {
    return {
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      message: 'Cannot target a session outside the caller project',
    };
  }
  if (isExecutionClone(targetSession)) {
    return {
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      message: 'Cannot target an execution clone session',
    };
  }
  if (actionType === 'command' && typeof targetSession.agentType === 'string' && isRawCommandSessionAgentType(targetSession.agentType)) {
    return {
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      message: 'MCP command cron jobs cannot target raw shell or script sessions',
    };
  }
  return { ok: true };
}

/**
 * Resolve and validate a cron target session within the caller's project.
 * Normalizes same-project main session names (`deck_<proj>_<role>`) into
 * `{ targetRole, targetSessionName: null }` to match server `cron-api.ts` validation.
 */
export function resolveCronTargetForProject(input: ResolveCronTargetInput): ResolveCronTargetResult {
  const {
    projectName,
    targetRole,
    hasTargetSessionName,
    targetSessionName,
    actionType,
    hasPreCheck,
    isParticipantTurn,
    sessions,
    existingTarget,
    isCreate,
  } = input;

  if (actionType === 'command' && hasPreCheck && isParticipantTurn) {
    return {
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      message: 'preCheck is only allowed for host owner sessions',
    };
  }

  if (targetRole !== undefined && !CRON_MAIN_ROLE_PATTERN.test(targetRole)) {
    return {
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'targetRole must be brain or w<number>',
    };
  }

  let normalizedRole: string | undefined = targetRole;
  let normalizedSessionName: string | null | undefined = isCreate ? null : undefined;

  if (hasTargetSessionName) {
    if (targetSessionName === null) {
      normalizedSessionName = null;
    } else if (typeof targetSessionName !== 'string') {
      return {
        ok: false,
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        message: 'targetSessionName must be a session name string or null',
      };
    } else {
      const trimmed = targetSessionName.trim();
      if (!trimmed) {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
          message: 'targetSessionName must not be empty',
        };
      }
      const knownSession = sessions.find((candidate) => candidate.name === trimmed);
      const isCanonicalProjectMain = (() => {
        const prefix = `deck_${projectName}_`;
        if (!trimmed.startsWith(prefix)) return null;
        const suffix = trimmed.slice(prefix.length);
        return CRON_MAIN_ROLE_PATTERN.test(suffix) ? suffix : null;
      })();
      const isSubName = CRON_SUB_SESSION_PATTERN.test(trimmed);
      const mainRoleFromRecord = knownSession ? getCronMainSessionRole(knownSession, sessions) : null;
      const isMainFromRecord = Boolean(mainRoleFromRecord);
      const treatAsMain = knownSession
        ? isMainFromRecord
        : Boolean(isCanonicalProjectMain);
      const mainMatch = !treatAsMain && !isSubName ? MAIN_SESSION_PATTERN.exec(trimmed) : null;

      if (treatAsMain) {
        const effectiveProject = knownSession
          ? resolveEffectiveProjectName(knownSession, sessions)
          : projectName;
        if (effectiveProject !== projectName) {
          return {
            ok: false,
            reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
            message: 'Cannot target a session outside the caller project',
          };
        }
        const matchedRole = knownSession
          ? mainRoleFromRecord!
          : isCanonicalProjectMain!;
        if (targetRole !== undefined && targetRole !== matchedRole) {
          return {
            ok: false,
            reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
            message: 'targetRole conflicts with targetSessionName',
          };
        }
        if (knownSession) {
          const check = validateResolvedSession(knownSession, sessions, projectName, actionType);
          if (!check.ok) return check;
          const dispatchLookup = findCronMainSession(projectName, matchedRole, sessions);
          if (!dispatchLookup.ok) {
            return {
              ok: false,
              reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
              message: `targetRole "${matchedRole}" is ambiguous across multiple main sessions in project "${projectName}": ${dispatchLookup.matches.join(', ')}`,
            };
          }
          if (dispatchLookup.session && dispatchLookup.session.name !== knownSession.name) {
            return {
              ok: false,
              reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
              message: `Main session "${knownSession.name}" cannot be normalized because "${projectName}/${matchedRole}" resolves to "${dispatchLookup.session.name}"`,
            };
          }
        }
        normalizedRole = matchedRole;
        normalizedSessionName = null;
      } else if (mainMatch) {
        const sessionProject = mainMatch[1];
        if (sessionProject !== projectName) {
          return {
            ok: false,
            reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
            message: 'Cannot target a session outside the caller project',
          };
        }
        const matchedRole = mainMatch[2];
        if (targetRole !== undefined && targetRole !== matchedRole) {
          return {
            ok: false,
            reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
            message: 'targetRole conflicts with targetSessionName',
          };
        }
        normalizedRole = matchedRole;
        normalizedSessionName = null;
      } else if (knownSession?.parentSession || isSubName) {
        if (knownSession) {
          const check = validateResolvedSession(knownSession, sessions, projectName, actionType);
          if (!check.ok) return check;
        } else if (actionType === 'command' && sessions.length > 0) {
          return {
            ok: false,
            reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
            message: `Target sub-session "${trimmed}" was not found in project "${projectName}"`,
          };
        }
        normalizedRole = targetRole ?? (existingTarget ? undefined : 'brain');
        normalizedSessionName = trimmed;
      } else {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
          message: 'targetSessionName must be deck_<project>_<role>, deck_sub_*, or null',
        };
      }
    }
  }

  // Enforce command target safety on the effective target (handles inherited
  // targets on cron_update and role-only main session targets).
  if (actionType === 'command') {
    const effectiveSessionName = normalizedSessionName !== undefined
      ? normalizedSessionName
      : (existingTarget?.targetSessionName ?? null);
    const effectiveRole = normalizedRole !== undefined
      ? normalizedRole
      : (existingTarget?.targetRole ?? 'brain');

    if (effectiveSessionName) {
      const targetSession = sessions.find((candidate) => candidate.name === effectiveSessionName);
      if (targetSession) {
        const check = validateResolvedSession(targetSession, sessions, projectName, 'command');
        if (!check.ok) return check;
      } else if (sessions.length > 0) {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
          message: `Target sub-session "${effectiveSessionName}" was not found in project "${projectName}"`,
        };
      }
    } else {
      const lookup = findCronMainSession(projectName, effectiveRole, sessions);
      if (!lookup.ok) {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
          message: `targetRole "${effectiveRole}" is ambiguous across multiple main sessions in project "${projectName}": ${lookup.matches.join(', ')}`,
        };
      }
      if (lookup.session) {
        const check = validateResolvedSession(lookup.session, sessions, projectName, 'command');
        if (!check.ok) return check;
      }
    }
  }

  return {
    ok: true,
    targetRole: normalizedRole,
    targetSessionName: normalizedSessionName,
  };
}
