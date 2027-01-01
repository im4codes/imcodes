import { isRawCommandSessionAgentType } from '../../shared/agent-types.js';
import { isExecutionClone } from '../../shared/execution-clone.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { resolveEffectiveProjectName, type SessionScopeRecord } from '../../shared/session-scope.js';

const MAIN_ROLE_PATTERN = /^(brain|w\d+)$/;
const MAIN_SESSION_PATTERN = /^deck_(.+)_(brain|w\d+)$/;
const SUB_SESSION_PATTERN = /^deck_sub_[a-zA-Z0-9_-]+$/;

export interface CronTargetSessionRecord extends SessionScopeRecord {
  role?: string;
  agentType?: string;
  executionCloneMetadata?: { kind?: unknown } | null;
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

  if (targetRole !== undefined && !MAIN_ROLE_PATTERN.test(targetRole)) {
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
        return MAIN_ROLE_PATTERN.test(suffix) ? suffix : null;
      })();
      const isSubName = SUB_SESSION_PATTERN.test(trimmed);
      const mainRoleFromRecord = (() => {
        if (!knownSession || knownSession.parentSession) return null;
        const effProj = resolveEffectiveProjectName(knownSession, sessions);
        const prefix = `deck_${effProj}_`;
        if (knownSession.name.startsWith(prefix)) {
          const suffix = knownSession.name.slice(prefix.length);
          if (MAIN_ROLE_PATTERN.test(suffix)) return suffix;
        }
        // Keep orphaned/legacy deck_sub_* records (without parentSession) classified as
        // sub-sessions unless their name matches deck_<effectiveProject>_<role> above.
        if (isSubName) return null;
        const explicitRole = knownSession.role?.trim();
        if (explicitRole && MAIN_ROLE_PATTERN.test(explicitRole)) return explicitRole;
        const parsed = MAIN_SESSION_PATTERN.exec(knownSession.name);
        return parsed?.[2] && MAIN_ROLE_PATTERN.test(parsed[2]) ? parsed[2] : null;
      })();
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
      const mainSessionName = `deck_${projectName}_${effectiveRole}`;
      const mainSession = sessions.find((candidate) => candidate.name === mainSessionName);
      if (mainSession) {
        const check = validateResolvedSession(mainSession, sessions, projectName, 'command');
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
