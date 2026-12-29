import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import type { WorkPlanSessionOption } from './api/work-plans.js';
import { isLegacyWorkerSessionKey } from './util/agent-session-picker.js';
import { formatWorkReportReadableSession } from './util/work-report-origin.js';

export const PRIMARY_SURFACES = {
  WORKSPACE: 'workspace',
  TASK_MODE: 'task_mode',
  WORK_REPORTS: 'work_reports',
} as const;

export type PrimarySurface = (typeof PRIMARY_SURFACES)[keyof typeof PRIMARY_SURFACES];

export type PrimarySurfaceSwipeDirection = 'enter' | 'exit' | 'switch';

/**
 * Circular 3-surface horizontal swipe graph:
 * `[Task Mode] ◀── [Workspace] ──▶ [Work Reports]`
 * - workspace:    swipe right (1) -> task_mode,    swipe left (-1) -> work_reports
 * - task_mode:    swipe left (-1) -> workspace,    swipe right (1) -> work_reports
 * - work_reports: swipe right (1) -> workspace,    swipe left (-1) -> task_mode
 */
export function resolvePrimarySurfaceSwipeTarget(
  current: PrimarySurface,
  swipeSign: 1 | -1,
): PrimarySurface {
  if (current === PRIMARY_SURFACES.WORKSPACE) {
    return swipeSign === 1 ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORK_REPORTS;
  }
  if (current === PRIMARY_SURFACES.TASK_MODE) {
    return swipeSign === -1 ? PRIMARY_SURFACES.WORKSPACE : PRIMARY_SURFACES.WORK_REPORTS;
  }
  return swipeSign === 1 ? PRIMARY_SURFACES.WORKSPACE : PRIMARY_SURFACES.TASK_MODE;
}

export function resolvePrimarySurfaceSwipeDirection(
  from: PrimarySurface,
  target: PrimarySurface,
): PrimarySurfaceSwipeDirection {
  if (from === PRIMARY_SURFACES.WORKSPACE) return 'enter';
  if (target === PRIMARY_SURFACES.WORKSPACE) return 'exit';
  return 'switch';
}

export function resolvePrimarySurfacePinchTarget(current: PrimarySurface): PrimarySurface {
  if (current === PRIMARY_SURFACES.WORKSPACE) return PRIMARY_SURFACES.TASK_MODE;
  return PRIMARY_SURFACES.WORKSPACE;
}

export function resolvePrimarySurfaceOverlaySelector(surface: PrimarySurface): string | null {
  if (surface === PRIMARY_SURFACES.TASK_MODE) return '.global-task-mode-overlay';
  if (surface === PRIMARY_SURFACES.WORK_REPORTS) return '.work-reports-overlay';
  return null;
}

export interface WorkPlanActiveSessionLike {
  name: string;
  label?: string | null;
  project?: string | null;
  projectDir?: string | null;
  incognito?: boolean;
}

export interface WorkPlanServerLike {
  id: string;
  name: string;
  remark?: string | null;
  online: boolean;
}

export interface WorkPlanFetchedSessionLike {
  name: string;
  project_name?: string | null;
  project_dir?: string | null;
  label?: string | null;
  incognito?: boolean;
}

export type WorkPlanBrainSummaryLike = Pick<
  GlobalTaskBrainSummary,
  'serverId' | 'serverName' | 'serverOnline' | 'sessionName' | 'projectName' | 'label'
> & {
  incognito?: boolean;
};

export type FetchedSessionsByServerLike =
  | ReadonlyMap<string, ReadonlyArray<WorkPlanFetchedSessionLike>>
  | Readonly<Record<string, ReadonlyArray<WorkPlanFetchedSessionLike>>>;

export interface BuildAllOnlineWorkPlanSessionsInput {
  selectedServerId?: string | null;
  selectedServerName?: string | null;
  activeSessions: ReadonlyArray<WorkPlanActiveSessionLike>;
  servers: ReadonlyArray<WorkPlanServerLike>;
  serverOrder?: readonly string[];
  brains: ReadonlyArray<WorkPlanBrainSummaryLike>;
  fetchedSessionsByServer?: FetchedSessionsByServerLike;
}

function getFetchedSessionsForServer(
  source: FetchedSessionsByServerLike | undefined,
  serverId: string,
): ReadonlyArray<WorkPlanFetchedSessionLike> {
  if (!source) return [];
  if (source instanceof Map) {
    return source.get(serverId) ?? [];
  }
  const record = source as Readonly<Record<string, ReadonlyArray<WorkPlanFetchedSessionLike> | undefined>>;
  return record[serverId] ?? [];
}

function hasFetchedServerEntry(
  source: FetchedSessionsByServerLike | undefined,
  serverId: string,
): boolean {
  if (!source) return false;
  if (source instanceof Map) return source.has(serverId);
  return Object.prototype.hasOwnProperty.call(source, serverId);
}

function orderOnlineServers(
  servers: ReadonlyArray<WorkPlanServerLike>,
  selectedServerId: string | null,
  serverOrder?: readonly string[],
): WorkPlanServerLike[] {
  const orderIndex = new Map<string, number>();
  if (serverOrder) {
    for (let i = 0; i < serverOrder.length; i += 1) {
      const id = serverOrder[i];
      if (id && !orderIndex.has(id)) orderIndex.set(id, i);
    }
  }
  const inputIndex = new Map<string, number>();
  const online: WorkPlanServerLike[] = [];
  for (let i = 0; i < servers.length; i += 1) {
    const server = servers[i];
    if (!server || !server.id || !server.online) continue;
    inputIndex.set(server.id, i);
    online.push(server);
  }
  online.sort((a, b) => {
    const aSelected = selectedServerId !== null && a.id === selectedServerId;
    const bSelected = selectedServerId !== null && b.id === selectedServerId;
    if (aSelected !== bSelected) return aSelected ? -1 : 1;
    const aOrd = orderIndex.get(a.id);
    const bOrd = orderIndex.get(b.id);
    if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) return aOrd - bOrd;
    if (aOrd !== undefined) return -1;
    if (bOrd !== undefined) return 1;
    return (inputIndex.get(a.id) ?? 0) - (inputIndex.get(b.id) ?? 0);
  });
  return online;
}

/**
 * Return online non-selected server IDs that have no session entries in `brains`
 * and have not yet been fetched into `fetchedSessionsByServer`.
 */
export function findMissingOnlineWorkPlanServerIds(input: {
  selectedServerId?: string | null;
  servers: ReadonlyArray<WorkPlanServerLike>;
  serverOrder?: readonly string[];
  brains: ReadonlyArray<Pick<WorkPlanBrainSummaryLike, 'serverId' | 'serverOnline'>>;
  fetchedSessionsByServer?: FetchedSessionsByServerLike;
}): string[] {
  const selectedId = input.selectedServerId?.trim() || null;
  const coveredServerIds = new Set<string>();
  for (const brain of input.brains) {
    if (brain.serverId && brain.serverOnline !== false) {
      coveredServerIds.add(brain.serverId);
    }
  }
  const ordered = orderOnlineServers(input.servers, selectedId, input.serverOrder);
  const missing: string[] = [];
  for (const server of ordered) {
    if (selectedId && server.id === selectedId) continue;
    if (coveredServerIds.has(server.id)) continue;
    if (hasFetchedServerEntry(input.fetchedSessionsByServer, server.id)) continue;
    missing.push(server.id);
  }
  return missing;
}

/**
 * Aggregate non-incognito session options across the active selected server and all online servers.
 * Deterministic ordering: selected server first, then online servers ordered by `serverOrder` / `servers`.
 * Deduplicates by `${serverId}::${sessionName}` while preserving `projectDir` from active sessions (or fetched rows).
 */
export function buildAllOnlineWorkPlanSessions(
  input: BuildAllOnlineWorkPlanSessionsInput,
): WorkPlanSessionOption[] {
  const selectedId = input.selectedServerId?.trim() || null;
  const serverById = new Map<string, WorkPlanServerLike>();
  for (const server of input.servers) {
    if (server?.id) serverById.set(server.id, server);
  }

  const resolveServerName = (serverId: string, fallback?: string | null): string => {
    const known = serverById.get(serverId);
    const preferred = serverId === selectedId ? input.selectedServerName : undefined;
    return (
      preferred?.trim()
      || known?.remark?.trim()
      || known?.name?.trim()
      || fallback?.trim()
      || serverId
    );
  };

  const result: WorkPlanSessionOption[] = [];
  const seen = new Set<string>();

  const pushUnique = (option: WorkPlanSessionOption): void => {
    const key = `${option.serverId}::${option.sessionName}`;
    if (!option.serverId || !option.sessionName || seen.has(key)) return;
    seen.add(key);
    result.push(option);
  };

  const resolveReadableLabel = (
    sessionName: string,
    label?: string | null,
    projectName?: string | null,
  ): string | null => {
    const readable = formatWorkReportReadableSession({
      sessionLabel: label,
      projectName,
      sessionName,
    });
    return readable || null;
  };

  // 1. Selected server's live sessions first (keeps full projectDir, label, project).
  if (selectedId) {
    const serverName = resolveServerName(selectedId);
    const selectedServerOnline = serverById.get(selectedId)?.online ?? true;
    for (const s of input.activeSessions) {
      if (!s || !s.name || s.incognito || isLegacyWorkerSessionKey(s.name)) continue;
      pushUnique({
        serverId: selectedId,
        serverName,
        sessionName: s.name,
        sessionLabel: resolveReadableLabel(s.name, s.label, s.project),
        projectName: s.project || null,
        projectDir: s.projectDir || null,
        online: selectedServerOnline,
      });
    }
  }

  const orderedOnlineServers = orderOnlineServers(input.servers, selectedId, input.serverOrder);
  const brainsByServer = new Map<string, WorkPlanBrainSummaryLike[]>();
  for (const brain of input.brains) {
    if (!brain || !brain.serverId || !brain.sessionName || brain.incognito) continue;
    if (brain.serverOnline === false || isLegacyWorkerSessionKey(brain.sessionName)) continue;
    const list = brainsByServer.get(brain.serverId);
    if (list) list.push(brain);
    else brainsByServer.set(brain.serverId, [brain]);
  }

  // 2. Online servers' sessions from globalTaskModeStore brains + optional fetched session rows.
  for (const server of orderedOnlineServers) {
    const fetchedRows = getFetchedSessionsForServer(input.fetchedSessionsByServer, server.id);
    const fetchedByName = new Map<string, WorkPlanFetchedSessionLike>();
    for (const row of fetchedRows) {
      if (row?.name && !row.incognito && !isLegacyWorkerSessionKey(row.name)) {
        fetchedByName.set(row.name, row);
      }
    }

    const brains = brainsByServer.get(server.id) ?? [];
    for (const brain of brains) {
      const fetched = fetchedByName.get(brain.sessionName);
      const projectName = brain.projectName || fetched?.project_name || null;
      pushUnique({
        serverId: server.id,
        serverName: resolveServerName(server.id, brain.serverName),
        sessionName: brain.sessionName,
        sessionLabel: resolveReadableLabel(brain.sessionName, brain.label || fetched?.label, projectName),
        projectName,
        projectDir: fetched?.project_dir || null,
        online: true,
      });
    }

    for (const row of fetchedRows) {
      if (!row || !row.name || row.incognito || isLegacyWorkerSessionKey(row.name)) continue;
      pushUnique({
        serverId: server.id,
        serverName: resolveServerName(server.id),
        sessionName: row.name,
        sessionLabel: resolveReadableLabel(row.name, row.label, row.project_name),
        projectName: row.project_name || null,
        projectDir: row.project_dir || null,
        online: true,
      });
    }
  }

  return result;
}
