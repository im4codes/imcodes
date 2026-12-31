import { sanitizeProjectName } from '@shared/sanitize-project-name.js';
import type { WsClient } from '../ws-client.js';
import { buildReadableProjectDir } from '../util/project-dir-slug.js';
import {
  ORG_UNIT_SPAWN_ERROR_CODES,
  OrgUnitSpawnError,
} from './org-unit-errors.js';

export interface SpawnOrgUnitSessionParams {
  project: string;
  dir: string;
  agentType: string;
  requestedModel?: string;
  timeoutMs?: number;
  /**
   * When retrying after an uncertain/timeout failure, probe `session_list`
   * before sending another `session.start` so an already-created matching
   * session can be adopted without hitting a duplicate error or claiming an
   * unrelated session.
   */
  preflightExisting?: boolean;
  preflightProbeMs?: number;
}

export interface AllocatedOrgUnitLaunchTarget {
  refId: string;
  project: string;
  sanitizedProject: string;
  dir: string;
}

const DEFAULT_SPAWN_TIMEOUT_MS = 25_000;
const SESSION_LIST_PROBE_MS = 10_000;
const DEFAULT_PREFLIGHT_PROBE_MS = 3_000;

/**
 * Normalize a workspace directory path for equality comparisons across POSIX
 * and Windows separators without mutating case on case-sensitive paths.
 */
export function normalizeCompareDir(rawDir: string): string {
  let normalized = rawDir.trim().replace(/\\/gu, '/');
  if (/^[A-Za-z]:\//u.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (/^[a-z]:\/$/u.test(normalized)) break;
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

const HOME_DIR_PREFIX_RE = /^(?:\/(?:home|Users)\/[^/]+|\/root|[a-z]:\/users\/[^/]+)$/iu;

/**
 * Compare a daemon-reported absolute `projectDir` against an expected workspace
 * directory that may use a leading `~/` (because the daemon runs `expandTilde`).
 * Rejects empty/missing reported dirs and non-home prefixes.
 */
export function doesReportedDirMatchExpected(reportedDir: string, expectedDir: string): boolean {
  const reported = normalizeCompareDir(reportedDir);
  const expected = normalizeCompareDir(expectedDir);
  if (!reported || !expected) return false;
  if (reported === expected) return true;
  if (expected.startsWith('~/')) {
    const suffix = expected.slice(1); // starts with '/'
    if (reported.length <= suffix.length || !reported.endsWith(suffix)) return false;
    const prefix = reported.slice(0, reported.length - suffix.length);
    return HOME_DIR_PREFIX_RE.test(prefix);
  }
  return false;
}

/**
 * Join a user-supplied base workspace root directory with a readable subdirectory slug.
 */
export function buildOrgUnitWorkspaceDir(
  baseDir: string,
  unitName: string,
  existingNames?: Iterable<string> | null,
): string {
  const trimmedBase = baseDir.trim().replace(/[\\/]+$/u, '');
  const defaultPath = buildReadableProjectDir(unitName, existingNames);
  if (!trimmedBase) {
    return defaultPath;
  }
  const slug = defaultPath.split('/').filter(Boolean).pop() ?? 'unit';
  const sep = trimmedBase.includes('\\') && !trimmedBase.includes('/') ? '\\' : '/';
  return `${trimmedBase}${sep}${slug}`;
}

/**
 * Deterministically pre-allocate collision-free project keys (both raw and
 * normalized by `sanitizeProjectName`) and unique workspace directories for all
 * draft org-unit nodes that launch a main session. Preview, execute, and retry
 * all consume this exact allocation.
 */
export function allocateOrgUnitLaunchTargets(
  nodes: readonly { refId: string; name: string; spawnMainSession: boolean }[],
  baseWorkspaceDir: string,
  existingProjectNames?: Iterable<string> | null,
): Record<string, AllocatedOrgUnitLaunchTarget> {
  const usedSanitizedProjects = new Set<string>();
  const usedRawProjects = new Set<string>();
  if (existingProjectNames) {
    for (const raw of existingProjectNames) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      usedRawProjects.add(trimmed.toLowerCase());
      usedSanitizedProjects.add(sanitizeProjectName(trimmed));
    }
  }

  const usedSlugs = new Set<string>();
  const usedDirs = new Set<string>();
  const result: Record<string, AllocatedOrgUnitLaunchTarget> = {};

  for (const node of nodes) {
    if (!node.spawnMainSession) continue;
    const baseName = node.name.trim() || 'unit';
    let candidateProject = baseName;
    let candidateSanitized = sanitizeProjectName(candidateProject);
    let suffix = 2;
    while (
      usedRawProjects.has(candidateProject.toLowerCase())
      || usedSanitizedProjects.has(candidateSanitized)
    ) {
      candidateProject = `${baseName} ${suffix}`;
      candidateSanitized = sanitizeProjectName(candidateProject);
      suffix += 1;
    }
    usedRawProjects.add(candidateProject.toLowerCase());
    usedSanitizedProjects.add(candidateSanitized);

    let dir = buildOrgUnitWorkspaceDir(baseWorkspaceDir, candidateProject, usedSlugs);
    let normalizedDir = normalizeCompareDir(dir);
    let dirSuffix = 2;
    while (usedDirs.has(normalizedDir)) {
      dir = buildOrgUnitWorkspaceDir(baseWorkspaceDir, `${candidateProject}_${dirSuffix}`, usedSlugs);
      normalizedDir = normalizeCompareDir(dir);
      dirSuffix += 1;
    }
    const slug = dir.split(/[\\/]/u).filter(Boolean).pop();
    if (slug) usedSlugs.add(slug);
    usedDirs.add(normalizedDir);

    result[node.refId] = {
      refId: node.refId,
      project: candidateProject,
      sanitizedProject: candidateSanitized,
      dir,
    };
  }

  return result;
}

type SessionListEntryMatch =
  | { kind: 'match'; name: string }
  | { kind: 'conflict' }
  | { kind: 'none' };

function inspectSessionListMatch(
  sessions: readonly unknown[],
  sanitizedProject: string,
  expectedSessionName: string,
  expectedNormalizedDir: string,
): SessionListEntryMatch {
  let sawConflict = false;
  for (const raw of sessions) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as {
      name?: unknown;
      state?: unknown;
      role?: unknown;
      project?: unknown;
      projectDir?: unknown;
    };
    if (item.state === 'stopped') continue;
    const name = typeof item.name === 'string' ? item.name : '';
    const isMain = item.role === 'brain' || (!item.role && name === expectedSessionName);
    if (!isMain || name.startsWith('deck_sub_')) continue;
    const projectMatches = typeof item.project === 'string'
      && sanitizeProjectName(item.project) === sanitizedProject;
    if (name !== expectedSessionName && !projectMatches) continue;

    // Require explicit matching `projectDir` so retries never adopt an unrelated
    // session or a record lacking directory information.
    const reportedDir = typeof item.projectDir === 'string' && item.projectDir.trim()
      ? item.projectDir.trim()
      : '';
    if (!reportedDir || !doesReportedDirMatchExpected(reportedDir, expectedNormalizedDir)) {
      sawConflict = true;
      continue;
    }
    if (name) {
      return { kind: 'match', name };
    }
  }
  return sawConflict ? { kind: 'conflict' } : { kind: 'none' };
}

function isDuplicateSessionError(msg: Record<string, unknown>): boolean {
  const errCode = typeof msg.error === 'string' ? msg.error.trim().toLowerCase() : '';
  if (errCode === 'duplicate_active_session') return true;
  const text = typeof msg.message === 'string' ? msg.message.toLowerCase() : '';
  return text.includes('already exists') || text.includes('already in progress');
}

/**
 * Start a main session through the existing WebSocket `session.start` contract
 * and wait for daemon confirmation (`session.event`, `session_list`, or `session.error`).
 */
export function spawnOrgUnitMainSession(
  ws: Pick<WsClient, 'connected' | 'onMessage' | 'sendSessionCommand' | 'requestSessionList'>,
  params: SpawnOrgUnitSessionParams,
): Promise<string> {
  if (!ws.connected) {
    return Promise.reject(new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.SERVER_OFFLINE));
  }
  const trimmedProject = params.project.trim();
  const trimmedDir = params.dir.trim();
  const trimmedAgentType = params.agentType.trim();
  if (!trimmedProject) {
    return Promise.reject(new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_REQUIRED));
  }
  if (!trimmedDir) {
    return Promise.reject(new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.DIR_REQUIRED));
  }
  if (!trimmedAgentType) {
    return Promise.reject(new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.AGENT_REQUIRED));
  }

  const sanitizedProject = sanitizeProjectName(trimmedProject);
  const expectedSessionName = `deck_${sanitizedProject}_brain`;
  const expectedNormalizedDir = normalizeCompareDir(trimmedDir);
  const timeoutMs = params.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  const preflightProbeMs = params.preflightProbeMs ?? Math.min(
    DEFAULT_PREFLIGHT_PROBE_MS,
    Math.max(100, Math.floor(timeoutMs / 3)),
  );

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let startSent = false;
    let awaitingDuplicateProbe = false;
    let unsub: (() => void) | null = null;
    let preflightTimer: ReturnType<typeof setTimeout> | null = null;
    let probeTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (preflightTimer) {
        clearTimeout(preflightTimer);
        preflightTimer = null;
      }
      if (probeTimer) {
        clearTimeout(probeTimer);
        probeTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      unsub?.();
      unsub = null;
    };

    const finishOk = (sessionName: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(sessionName);
    };

    const finishErr = (code: OrgUnitSpawnError['code'], detail?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new OrgUnitSpawnError(code, detail));
    };

    const sendStartCommand = () => {
      if (settled || startSent) return;
      startSent = true;
      if (preflightTimer) {
        clearTimeout(preflightTimer);
        preflightTimer = null;
      }
      try {
        ws.sendSessionCommand('start', {
          project: trimmedProject,
          dir: trimmedDir,
          agentType: trimmedAgentType,
          ...(params.requestedModel?.trim() ? { requestedModel: params.requestedModel.trim() } : {}),
        });
      } catch (err) {
        finishErr(
          ORG_UNIT_SPAWN_ERROR_CODES.WS_SEND_FAILED,
          err instanceof Error ? err.message : String(err),
        );
      }
    };

    unsub = ws.onMessage((rawMsg) => {
      const msg = rawMsg as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'session.event') {
        const name = typeof msg.session === 'string' ? msg.session : '';
        if (name !== expectedSessionName) return;
        if (msg.event === 'started') {
          finishOk(name);
        } else if (msg.event === 'error') {
          finishErr(
            ORG_UNIT_SPAWN_ERROR_CODES.START_FAILED,
            typeof msg.state === 'string' ? msg.state : undefined,
          );
        }
        return;
      }
      if (msg.type === 'session_list' && Array.isArray(msg.sessions)) {
        if (!params.preflightExisting) {
          // Initial starts must confirm via authoritative `session.event: started`
          // so a pre-existing session in an out-of-order broadcast list is never adopted.
          return;
        }
        const match = inspectSessionListMatch(
          msg.sessions,
          sanitizedProject,
          expectedSessionName,
          expectedNormalizedDir,
        );
        if (match.kind === 'match') {
          finishOk(match.name);
          return;
        }
        if (match.kind === 'conflict') {
          finishErr(ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_NAME_CONFLICT);
          return;
        }
        if (!startSent && params.preflightExisting) {
          sendStartCommand();
          return;
        }
        if (awaitingDuplicateProbe) {
          awaitingDuplicateProbe = false;
          finishErr(ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_NAME_CONFLICT);
        }
        return;
      }
      if (msg.type === 'session.error') {
        const errProj = typeof msg.project === 'string' ? sanitizeProjectName(msg.project) : '';
        if (errProj !== sanitizedProject) return;
        const detail = typeof msg.message === 'string' && msg.message.trim() ? msg.message : undefined;
        if (isDuplicateSessionError(msg)) {
          // Only probe/adopt on uncertain retries after a timeout/send failure;
          // initial duplicate errors always indicate a pre-existing session.
          if (params.preflightExisting && typeof ws.requestSessionList === 'function') {
            awaitingDuplicateProbe = true;
            try {
              ws.requestSessionList();
              return;
            } catch {
              awaitingDuplicateProbe = false;
            }
          }
          finishErr(ORG_UNIT_SPAWN_ERROR_CODES.PROJECT_NAME_CONFLICT, detail);
          return;
        }
        finishErr(ORG_UNIT_SPAWN_ERROR_CODES.START_FAILED, detail);
      }
    });

    timeoutTimer = setTimeout(() => {
      finishErr(ORG_UNIT_SPAWN_ERROR_CODES.TIMEOUT);
    }, timeoutMs);

    if (params.preflightExisting && typeof ws.requestSessionList === 'function') {
      preflightTimer = setTimeout(() => {
        if (settled || startSent) return;
        sendStartCommand();
      }, preflightProbeMs);
      try {
        ws.requestSessionList();
      } catch {
        sendStartCommand();
      }
      probeTimer = setTimeout(() => {
        if (settled) return;
        try {
          ws.requestSessionList?.();
        } catch {
          // Keep waiting for timeout or authoritative daemon event.
        }
      }, Math.min(SESSION_LIST_PROBE_MS, Math.max(100, Math.floor(timeoutMs / 2))));
    } else {
      sendStartCommand();
    }
  });
}
