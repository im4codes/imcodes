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
import {
  ADVISORY_COUNCIL_MAX_ADVISORS,
  isAdvisoryAdvisorSubSession,
  patchTransportConfigAdvisor,
  type AdvisoryAdvisorMetadata,
} from '../../shared/advisory-council.js';
import { TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT } from '../../shared/task-pair.js';
import {
  isKnownTestProjectDir,
  isKnownTestSessionLike,
  isTestSessionGuardedEnvironment,
} from '../../shared/test-session-guard.js';
import { getSession, listSessions, type SessionRecord } from '../store/session-store.js';
import logger from '../util/logger.js';
import { getActiveServerLink } from './active-server-link.js';
import {
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
} from './session-identity-local-store.js';
import { startSubSession, stopSubSession, subSessionName, type SubSessionRecord } from './subsession-manager.js';
import { setSubSessionPinOnDaemon } from './subsession-pin.js';
import { announceSubSession, type SubSessionAnnounceOutcome } from './subsession-sync.js';

export const SUBSESSION_IDENTITY_HINT =
  'No session role identity was set. If assigning a role/persona, set a real session identity via identity param or session_identity_set(target=..., identityScope="session", content=...) instead of relying on label/alias alone.';

interface PendingSubSessionCleanup {
  projectName: string;
  sessionName: string;
  scopeKey: string | null;
  link: unknown;
  stopConfirmed: boolean;
  lastError: string;
  attempts: number;
  lookup: (name: string) => SessionRecord | null | undefined;
  stopFn: (sessionName: string, link: unknown) => Promise<{ ok: boolean; failed?: Array<{ sessionName?: string; message?: string }> }>;
  removeIdentityFn: (scope: typeof SESSION_IDENTITY_SCOPES.SESSION, scopeKey: string) => Promise<unknown>;
}

const CLEANUP_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000] as const;

// Track concurrent in-flight creations per project so parallel calls cannot exceed the cap.
const inFlightBySessionName = new Map<string, string>();
const inFlightAdvisorByParent = new Map<string, Set<string>>();
// Track failed rollbacks keyed strictly by the created sessionName so retries clean only that record.
const pendingCleanupBySessionName = new Map<string, PendingSubSessionCleanup>();
// Single-flight dedup so concurrent background/create retries never double-stop or race.
const inFlightCleanupBySessionName = new Map<string, Promise<{ ok: true } | { ok: false; error: string }>>();
const pendingCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearPendingCleanupTimer(sessionName: string): void {
  const timer = pendingCleanupTimers.get(sessionName);
  if (timer) {
    clearTimeout(timer);
    pendingCleanupTimers.delete(sessionName);
  }
}

function countProjectSubSessions(projectName: string, sessions: readonly SessionRecord[]): number {
  const names = new Set<string>();
  for (const s of sessions) {
    // Pinned Advisory Council advisors use a dedicated per-Brain allowance (<= 5)
    // and must NOT consume the 30-session ordinary pool cap.
    if (isAdvisoryAdvisorSubSession(s)) continue;
    if (s.projectName === projectName && isSubSessionRecord(s) && s.state !== 'stopped') {
      names.add(s.name);
    }
  }
  for (const [name, proj] of inFlightBySessionName) {
    if (proj === projectName) names.add(name);
  }
  for (const [name, entry] of pendingCleanupBySessionName) {
    if (entry.projectName === projectName) names.add(name);
  }
  return names.size;
}

function countParentAdvisors(parentBrainSession: string, sessions: readonly SessionRecord[]): number {
  const names = new Set<string>();
  for (const s of sessions) {
    if (
      s.parentSession === parentBrainSession
      && s.state !== 'stopped'
      && isAdvisoryAdvisorSubSession(s)
    ) {
      names.add(s.name);
    }
  }
  const inFlight = inFlightAdvisorByParent.get(parentBrainSession);
  if (inFlight) {
    for (const name of inFlight) names.add(name);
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
  advisorMetadata?: AdvisoryAdvisorMetadata;
  targetServer?: string;
  targetServerId?: string;
}

export interface CreateSubSessionFromMcpDeps {
  getSession?: (name: string) => SessionRecord | null | undefined;
  listSessions?: () => SessionRecord[];
  upsertSession?: (record: SessionRecord) => void;
  persistSession?: (record: SessionRecord, name: string) => void;
  resolveServerId?: () => Promise<string>;
  startSubSession?: (sub: SubSessionRecord) => Promise<void>;
  stopSubSession?: (sessionName: string, link: unknown) => Promise<{ ok: boolean; failed?: Array<{ sessionName?: string; message?: string }> }>;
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

function formatStopFailureDetail(res: { ok: boolean; failed?: Array<{ sessionName?: string; message?: string }> }): string {
  const details = (res.failed ?? [])
    .map((f) => (f.message ? `${f.sessionName ?? 'session'}: ${f.message}` : f.sessionName ?? 'stop failed'))
    .filter(Boolean);
  return details.length > 0 ? details.join('; ') : 'stop returned ok=false';
}

async function runSinglePendingCleanup(
  entry: PendingSubSessionCleanup,
  deps: {
    lookup: (name: string) => SessionRecord | null | undefined;
    stopFn: (sessionName: string, link: unknown) => Promise<{ ok: boolean; failed?: Array<{ sessionName?: string; message?: string }> }>;
    removeIdentityFn: (scope: typeof SESSION_IDENTITY_SCOPES.SESSION, scopeKey: string) => Promise<unknown>;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!entry.stopConfirmed) {
    try {
      const stopRes = await deps.stopFn(entry.sessionName, entry.link);
      if (!stopRes || stopRes.ok !== true) {
        const msg = `stop failed for ${entry.sessionName}: ${stopRes ? formatStopFailureDetail(stopRes) : 'empty result'}`;
        entry.lastError = msg;
        return { ok: false, error: msg };
      }
    } catch (err) {
      const msg = `stop threw for ${entry.sessionName}: ${err instanceof Error ? err.message : String(err)}`;
      entry.lastError = msg;
      return { ok: false, error: msg };
    }
    const leftover = deps.lookup(entry.sessionName);
    if (leftover && leftover.state !== 'stopped') {
      const msg = `session record still present after stop for ${entry.sessionName} (state=${leftover.state})`;
      entry.lastError = msg;
      return { ok: false, error: msg };
    }
    entry.stopConfirmed = true;
  }

  if (entry.scopeKey) {
    try {
      await deps.removeIdentityFn(SESSION_IDENTITY_SCOPES.SESSION, entry.scopeKey);
    } catch (err) {
      const msg = `identity cleanup failed for ${entry.sessionName} (${entry.scopeKey}): ${err instanceof Error ? err.message : String(err)}`;
      entry.lastError = msg;
      return { ok: false, error: msg };
    }
  }

  pendingCleanupBySessionName.delete(entry.sessionName);
  return { ok: true };
}

async function runSinglePendingCleanupSingleFlight(
  entry: PendingSubSessionCleanup,
  deps: {
    lookup: (name: string) => SessionRecord | null | undefined;
    stopFn: (sessionName: string, link: unknown) => Promise<{ ok: boolean; failed?: Array<{ sessionName?: string; message?: string }> }>;
    removeIdentityFn: (scope: typeof SESSION_IDENTITY_SCOPES.SESSION, scopeKey: string) => Promise<unknown>;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const existing = inFlightCleanupBySessionName.get(entry.sessionName);
  if (existing) {
    return existing;
  }
  const run = runSinglePendingCleanup(entry, deps)
    .then((res) => {
      if (res.ok) {
        clearPendingCleanupTimer(entry.sessionName);
      }
      return res;
    })
    .finally(() => {
      inFlightCleanupBySessionName.delete(entry.sessionName);
    });
  inFlightCleanupBySessionName.set(entry.sessionName, run);
  return run;
}

function schedulePendingCleanupRetry(entry: PendingSubSessionCleanup): void {
  if (pendingCleanupTimers.has(entry.sessionName)) return;
  if (entry.attempts >= CLEANUP_RETRY_DELAYS_MS.length) return;
  const delayMs = CLEANUP_RETRY_DELAYS_MS[entry.attempts]!;
  const timer = setTimeout(() => {
    pendingCleanupTimers.delete(entry.sessionName);
    const current = pendingCleanupBySessionName.get(entry.sessionName);
    if (!current) return;
    void runSinglePendingCleanupSingleFlight(current, {
      lookup: current.lookup,
      stopFn: current.stopFn,
      removeIdentityFn: current.removeIdentityFn,
    }).then((res) => {
      if (!res.ok) {
        current.attempts += 1;
        schedulePendingCleanupRetry(current);
      }
    });
  }, delayMs);
  timer.unref?.();
  pendingCleanupTimers.set(entry.sessionName, timer);
}

export async function retryPendingSubSessionCleanups(
  deps: CreateSubSessionFromMcpDeps = {},
  options?: { projectName?: string },
): Promise<{ cleaned: string[]; remaining: Array<{ sessionName: string; error: string }> }> {
  const cleaned: string[] = [];
  const remaining: Array<{ sessionName: string; error: string }> = [];
  for (const entry of [...pendingCleanupBySessionName.values()]) {
    if (options?.projectName !== undefined && entry.projectName !== options.projectName) {
      continue;
    }
    const res = await runSinglePendingCleanupSingleFlight(entry, {
      lookup: deps.getSession ?? entry.lookup ?? getSession,
      stopFn: deps.stopSubSession ?? entry.stopFn ?? ((name: string, link: unknown) => stopSubSession(name, link as Parameters<typeof stopSubSession>[1])),
      removeIdentityFn: deps.removeIdentity ?? entry.removeIdentityFn ?? removeLocalSessionIdentityProfile,
    });
    if (res.ok) {
      cleaned.push(entry.sessionName);
    } else {
      remaining.push({ sessionName: entry.sessionName, error: res.error });
    }
  }
  return { cleaned, remaining };
}

export function getPendingSubSessionCleanupsForTests(): Array<{
  sessionName: string;
  projectName: string;
  scopeKey: string | null;
  stopConfirmed: boolean;
  lastError: string;
  attempts: number;
}> {
  return [...pendingCleanupBySessionName.values()].map((e) => ({
    sessionName: e.sessionName,
    projectName: e.projectName,
    scopeKey: e.scopeKey,
    stopConfirmed: e.stopConfirmed,
    lastError: e.lastError,
    attempts: e.attempts,
  }));
}

export function __resetPendingSubSessionCleanupsForTests(): void {
  for (const sessionName of [...pendingCleanupTimers.keys()]) {
    clearPendingCleanupTimer(sessionName);
  }
  pendingCleanupBySessionName.clear();
  inFlightCleanupBySessionName.clear();
}

async function defaultResolveBoundServerId(): Promise<string> {
  const { loadCredentials } = await import('../bind/bind-flow.js');
  const creds = await loadCredentials();
  return creds?.serverId ?? '';
}

export async function createSubSessionFromMcp(
  input: CreateSubSessionFromMcpInput,
  deps: CreateSubSessionFromMcpDeps = {},
): Promise<SessionCreateResult> {
  const lookup = deps.getSession ?? getSession;
  const listAll = deps.listSessions ?? (() => listSessions());
  const resolveServerId = deps.resolveServerId ?? defaultResolveBoundServerId;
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
  let localServerId: string;
  try {
    localServerId = (await resolveServerId()) ?? '';
  } catch (err) {
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
      message: `Unable to determine local server binding for session creation: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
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
  const pinned = input.advisorMetadata ? true : input.pin !== false;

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

  // Reclaim any recovered transient rollbacks for this project before checking capacity.
  await retryPendingSubSessionCleanups(deps, { projectName: caller.projectName });

  const allSessions = listAll();
  if (input.advisorMetadata) {
    const advisorCount = countParentAdvisors(caller.name, allSessions);
    if (advisorCount >= ADVISORY_COUNCIL_MAX_ADVISORS) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: `Advisory Council advisor limit reached for "${caller.name}" (${advisorCount}/${ADVISORY_COUNCIL_MAX_ADVISORS}). Remove an advisor slot first.`,
      };
    }
  } else {
    const currentCount = countProjectSubSessions(caller.projectName, allSessions);
    if (currentCount >= maxPerProject) {
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INVALID_REQUEST,
        message: `Sub-session limit reached for project "${caller.projectName}" (${currentCount}/${maxPerProject}). Close unused sub-sessions with session_close first.`,
      };
    }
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
  if (input.advisorMetadata) {
    let set = inFlightAdvisorByParent.get(caller.name);
    if (!set) {
      set = new Set<string>();
      inFlightAdvisorByParent.set(caller.name, set);
    }
    set.add(sessionName);
  } else {
    inFlightBySessionName.set(sessionName, caller.projectName);
  }
  let wroteIdentityScopeKey: string | null = null;
  let started = false;

  const rollback = async (): Promise<string | null> => {
    const entry: PendingSubSessionCleanup = {
      projectName: caller.projectName,
      sessionName,
      scopeKey: wroteIdentityScopeKey,
      link,
      stopConfirmed: !started,
      lastError: '',
      attempts: 0,
      lookup,
      stopFn,
      removeIdentityFn,
    };
    const res = await runSinglePendingCleanupSingleFlight(entry, { lookup, stopFn, removeIdentityFn });
    if (!res.ok) {
      pendingCleanupBySessionName.set(sessionName, entry);
      schedulePendingCleanupRetry(entry);
      logger.warn(
        { parentSession: caller.name, sessionName, scopeKey: wroteIdentityScopeKey, cleanupError: res.error },
        'createSubSessionFromMcp rollback incomplete; retained pending cleanup entry and scheduled bounded retry',
      );
      return res.error;
    }
    return null;
  };

  try {
    // Always persist session-scoped role identity BEFORE launch using the exact
    // same `sessionIdentitySessionKey(localServerId, sessionName)` convention as
    // `session-identity-resolver.ts` (including `:<sessionName>` when unbound),
    // so turn 1 and reloads read the persisted profile without mutating parent/project/user.
    if (trimmedIdentity) {
      const scopeKey = sessionIdentitySessionKey(localServerId, sessionName);
      await putIdentityFn({
        scope: SESSION_IDENTITY_SCOPES.SESSION,
        scopeKey,
        content: trimmedIdentity,
        source: 'mcp',
      });
      wroteIdentityScopeKey = scopeKey;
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
        const cleanupError = await rollback();
        return {
          ok: false,
          error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
          message: `Sub-session created but failed to pin: ${pinRes.message}${cleanupError ? ` (cleanup pending: ${cleanupError})` : ''}`,
        };
      }
    }

    if (input.advisorMetadata) {
      const createdRec = lookup(sessionName);
      if (createdRec) {
        const nextTc = patchTransportConfigAdvisor(createdRec.transportConfig, {
          ...input.advisorMetadata,
          parentBrainSession: caller.name,
        }, { pin: true });
        const updatedRec: SessionRecord = {
          ...createdRec,
          transportConfig: nextTc,
          updatedAt: Date.now(),
        };
        const { upsertSession: storeUpsertSession } = await import('../store/session-store.js');
        (deps.upsertSession ?? storeUpsertSession)(updatedRec);
        if (deps.persistSession) {
          deps.persistSession(updatedRec, sessionName);
        } else {
          const { persistSessionRecord } = await import('../agent/session-manager.js');
          persistSessionRecord(updatedRec, sessionName);
        }
      }
    }

    const announceOutcome = await announceFn(link, id);
    if (announceOutcome === 'failed') {
      const cleanupError = await rollback();
      return {
        ok: false,
        error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
        message: `Sub-session created but failed to announce to server: ${sessionName}${cleanupError ? ` (cleanup pending: ${cleanupError})` : ''}`,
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
      identityApplied: Boolean(wroteIdentityScopeKey),
      ...(wroteIdentityScopeKey ? {} : { identityHint: SUBSESSION_IDENTITY_HINT }),
    };
  } catch (err) {
    logger.warn({ err, parentSession: caller.name, sessionName }, 'createSubSessionFromMcp failed; rolling back');
    const cleanupError = await rollback();
    const baseMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: SESSION_CREATE_ERROR.INTERNAL_ERROR,
      message: `${baseMsg}${cleanupError ? ` (cleanup pending: ${cleanupError})` : ''}`,
    };
  } finally {
    inFlightBySessionName.delete(sessionName);
    const parentSet = inFlightAdvisorByParent.get(caller.name);
    if (parentSet) {
      parentSet.delete(sessionName);
      if (parentSet.size === 0) inFlightAdvisorByParent.delete(caller.name);
    }
  }
}
