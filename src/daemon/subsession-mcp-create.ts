/**
 * Daemon-side MCP handler for `session_create(kind="sub", ...)`.
 *
 * Allows a main (Brain) session to create a dedicated sub-session under its
 * own project/authority — optionally assigning a real `session`-scoped role
 * identity BEFORE first-turn launch, defaulting `pin=true` so it stays outside
 * automatic Task Pair pools, enforcing the per-project cap (30), and atomically
 * rolling back both the session and any written identity on launch/announce failure.
 */
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isSessionAgentType, isSubSessionRecord, unsupportedAgentTypeError } from '../../shared/agent-types.js';
import { isTransportAgent } from '../agent/detect.js';
import { isTransportEffortLevel, type TransportEffortLevel } from '../../shared/effort-levels.js';
import {
  SESSION_IDENTITY_SCOPES,
  sessionIdentityContentError,
  sessionIdentitySessionKey,
} from '../../shared/session-identity.js';
import {
  SESSION_CREATE_ERROR,
  SESSION_CREATE_KINDS,
  normalizeSessionLabelInput,
  type SessionCreateResult,
} from '../../shared/session-mcp-control.js';
import { TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT } from '../../shared/task-pair.js';
import {
  isKnownTestProjectDir,
  isKnownTestSessionLike,
  isTestSessionGuardedEnvironment,
} from '../../shared/test-session-guard.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { getActiveServerLink } from './active-server-link.js';
import { loadDaemonCredential } from './machine-mcp-deps.js';
import {
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
} from './session-identity-local-store.js';
import { startSubSession, stopSubSession, subSessionName, type SubSessionRecord } from './subsession-manager.js';
import { setSubSessionPinOnDaemon } from './subsession-pin.js';
import { announceSubSession, type SubSessionAnnounceOutcome } from './subsession-sync.js';

export const SUBSESSION_IDENTITY_HINT =
  'No session role identity was set. If assigning a role/persona, set a real session identity via identity param or session_identity_set(target=..., identityScope="session", content=...) instead of relying on label/alias alone.';

// Track concurrent in-flight creations per project so parallel calls cannot exceed the cap.
const inFlightBySessionName = new Map<string, string>();

function countProjectSubSessions(projectName: string, sessions: readonly SessionRecord[]): number {
  const names = new Set<string>();
  for (const s of sessions) {
    if (s.projectName === projectName && isSubSessionRecord(s) && s.state !== 'stopped') {
      names.add(s.name);
    }
  }
  for (const [name, proj] of inFlightBySessionName) {
    if (proj === projectName) names.add(name);
  }
  return names.size;
}

function allocateFreshSubId(lookup: (name: string) => SessionRecord | null | undefined): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = randomUUID().replace(/-/g, '').slice(0, 12);
    const name = subSessionName(id);
    if (!lookup(name) && !inFlightBySessionName.has(name)) {
      return id;
    }
  }
  throw new Error('Unable to allocate a unique sub-session id');
}

export interface CreateSubSessionFromMcpInput {
  callerName?: string;
  project?: string;
  dir?: string;
  agentType?: string;
  label?: string | null;
  model?: string;
  effort?: string;
  pin?: boolean;
  identity?: string;
  targetServer?: string;
  targetServerId?: string;
}

export interface CreateSubSessionFromMcpDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  listSessions?: () => SessionRecord[];
  resolveServerId?: () => Promise<string>;
  startSubSession?: (sub: SubSessionRecord) => Promise<void>;
  stopSubSession?: (sessionName: string, link: unknown) => Promise<{ ok: boolean }>;
  setPin?: typeof setSubSessionPinOnDaemon;
  announce?: (link: unknown, id: string) => Promise<SubSessionAnnounceOutcome>;
  getServerLink?: () => unknown;
  putIdentity?: (input: {
    scope: typeof SESSION_IDENTITY_SCOPES.SESSION;
    scopeKey: string;
    content: string;
    source: 'mcp';
  }) => Promise<unknown>;
  removeIdentity?: (
    scope: typeof SESSION_IDENTITY_SCOPES.SESSION,
    scopeKey: string,
  ) => Promise<unknown>;
  maxPerProject?: number;
  strictTestDirGuard?: boolean;
}

export async function createSubSessionFromMcp(
  input: CreateSubSessionFromMcpInput,
  deps: CreateSubSessionFromMcpDeps = {},
): Promise<SessionCreateResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const resolveServerId = deps.resolveServerId ?? (async () => (await loadDaemonCredential().catch(() => null))?.serverId ?? '');
  const startFn = deps.startSubSession ?? startSubSession;
  const stopFn = deps.stopSubSession ?? ((name: string, link: unknown) => stopSubSession(name, link as Parameters<typeof stopSubSession>[1]));
  const setPinFn = deps.setPin ?? setSubSessionPinOnDaemon;
  const announceFn = deps.announce ?? ((link: unknown, id: string) => announceSubSession(link as Parameters<typeof announceSubSession>[0], id));
  const getLink = deps.getServerLink ?? (() => getActiveServerLink());
  const putIdentityFn = deps.putIdentity ?? putLocalSessionIdentityProfile;
  const removeIdentityFn = deps.removeIdentity ?? removeLocalSessionIdentityProfile;
  const maxPerProject = deps.maxPerProject ?? TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT;

  const callerName = typeof input.callerName === 'string' ? input.callerName.trim() : '';
  const caller = callerName ? lookup(callerName) : undefined;
  if (!caller || caller.state === 'stopped' || isSubSessionRecord(caller) || caller.role !== 'brain') {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
      message: 'Only active main (Brain) sessions may create sub-sessions',
    };
  }

  const targetServer = typeof input.targetServer === 'string' ? input.targetServer.trim() : '';
  const targetServerId = typeof input.targetServerId === 'string' ? input.targetServerId.trim() : '';
  const localServerId = await resolveServerId();
  if (
    (targetServerId && (!localServerId || targetServerId !== localServerId))
    || (targetServer && (!localServerId || targetServer !== localServerId))
  ) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.SCOPE_FORBIDDEN,
      message: 'session_create(kind="sub") can only create sub-sessions under the local current Brain',
    };
  }

  if (input.pin !== undefined && typeof input.pin !== 'boolean') {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
      message: 'pin must be a boolean',
    };
  }
  const pinned = input.pin !== false;

  let trimmedIdentity: string | undefined;
  if (input.identity !== undefined) {
    if (typeof input.identity !== 'string') {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: 'identity must be a non-empty string',
      };
    }
    const candidate = input.identity.trim();
    if (!candidate) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: 'identity must be a non-empty string describing the role responsibilities (do not pass blank text)',
      };
    }
    const contentErr = sessionIdentityContentError(candidate, SESSION_IDENTITY_SCOPES.SESSION);
    if (contentErr) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: contentErr,
      };
    }
    trimmedIdentity = candidate;
  }

  let normalizedLabel: string | null | undefined;
  if ('label' in input && input.label !== undefined) {
    const labelRes = normalizeSessionLabelInput(input.label);
    if (!labelRes.ok) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: labelRes.error,
      };
    }
    normalizedLabel = labelRes.label;
  }

  const rawAgentType = typeof input.agentType === 'string' && input.agentType.trim()
    ? input.agentType.trim()
    : (caller.agentType && isSessionAgentType(caller.agentType) ? caller.agentType : 'claude-code');
  if (!isSessionAgentType(rawAgentType)) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.UNSUPPORTED_AGENT_TYPE,
      message: unsupportedAgentTypeError(rawAgentType).message,
    };
  }

  let effort: TransportEffortLevel | undefined;
  if (input.effort !== undefined) {
    const rawEffort = typeof input.effort === 'string' ? input.effort.trim() : '';
    if (!rawEffort || !isTransportEffortLevel(rawEffort)) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: `Unsupported effort level: ${String(input.effort)}`,
      };
    }
    effort = rawEffort;
  }

  const rawDir = input.dir;
  if (rawDir !== undefined && (typeof rawDir !== 'string' || rawDir.includes('\0') || !rawDir.trim() || !isAbsolute(rawDir.trim()))) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
      message: 'dir must be a valid absolute path',
    };
  }
  const resolvedDir = typeof rawDir === 'string' && rawDir.trim()
    ? rawDir.trim()
    : caller.projectDir;
  if (!resolvedDir || !resolvedDir.trim()) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
      message: 'Parent Brain session has no projectDir and dir was not provided',
    };
  }

  const currentCount = countProjectSubSessions(caller.projectName, listAll());
  if (currentCount >= maxPerProject) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INVALID_REQUEST,
      message: `Sub-session limit reached for project "${caller.projectName}" (${currentCount}/${maxPerProject}). Close unused sub-sessions with session_close first.`,
    };
  }

  let id: string;
  try {
    id = allocateFreshSubId(lookup);
  } catch (err) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const sessionName = subSessionName(id);

  const enforceTestDirGuard = !isTestSessionGuardedEnvironment() || deps.strictTestDirGuard === true;
  if (
    enforceTestDirGuard
    && (
      isKnownTestProjectDir(resolvedDir)
      || isKnownTestSessionLike({ name: sessionName, projectName: caller.projectName, projectDir: resolvedDir })
    )
  ) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.TEST_SESSION_BLOCKED,
      message: `Refusing to start known test session directory: ${resolvedDir}`,
    };
  }

  const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
  const link = getLink();
  inFlightBySessionName.set(sessionName, caller.projectName);
  let wroteIdentityScopeKey: string | null = null;
  let started = false;

  const rollback = async () => {
    if (started) {
      await stopFn(sessionName, link).catch(() => {});
    }
    if (wroteIdentityScopeKey) {
      await removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, wroteIdentityScopeKey).catch(() => {});
    }
  };

  try {
    // Write session-scoped role identity BEFORE launch so turn 1 inherits
    // user -> project -> session cleanly without altering parent/project/user identities.
    let fallbackIdentityPrompt: string | undefined;
    if (trimmedIdentity) {
      if (localServerId) {
        const scopeKey = sessionIdentitySessionKey(localServerId, sessionName);
        await putIdentityFn({
          scope: SESSION_IDENTITY_SCOPES.SESSION,
          scopeKey,
          content: trimmedIdentity,
          source: 'mcp',
        });
        wroteIdentityScopeKey = scopeKey;
      } else {
        fallbackIdentityPrompt = trimmedIdentity;
      }
    }

    const subRecord: SubSessionRecord = {
      id,
      type: rawAgentType,
      cwd: resolvedDir,
      runtimeType: isTransportAgent(rawAgentType) ? 'transport' : 'process',
      providerId: rawAgentType,
      ...(model ? { requestedModel: model } : {}),
      ...(effort ? { effort } : {}),
      ...(normalizedLabel !== undefined ? { label: normalizedLabel } : {}),
      parentSession: caller.name,
      fresh: true,
      ...(fallbackIdentityPrompt ? { identityPrompt: fallbackIdentityPrompt } : {}),
    };

    started = true;
    await startFn(subRecord);

    if (pinned) {
      const pinRes = await setPinFn({
        callerName: caller.name,
        target: sessionName,
        pinned: true,
      });
      if (!pinRes.ok) {
        await rollback();
        return {
          ok: false,
          error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
          message: `Sub-session created but failed to pin: ${pinRes.message}`,
        };
      }
    }

    const announceOutcome = await announceFn(link, id);
    if (announceOutcome === 'failed') {
      await rollback();
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
        message: `Sub-session created but failed to announce to server: ${sessionName}`,
      };
    }

    return {
      ok: true,
      kind: SESSION_CREATE_KINDS.SUB,
      id,
      sessionName,
      parentSession: caller.name,
      projectName: caller.projectName,
      projectDir: resolvedDir,
      agentType: rawAgentType,
      label: normalizedLabel ?? null,
      model: model ?? null,
      effort: effort ?? null,
      pinned,
      identityApplied: Boolean(trimmedIdentity),
      ...(trimmedIdentity ? {} : { identityHint: SUBSESSION_IDENTITY_HINT }),
    };
  } catch (err) {
    logger.warn({ err, parentSession: caller.name, sessionName }, 'createSubSessionFromMcp failed; rolling back');
    await rollback();
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    inFlightBySessionName.delete(sessionName);
  }
}
