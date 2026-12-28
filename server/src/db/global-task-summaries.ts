import {
  GLOBAL_TASK_NOTIFY_CHANNEL,
  GLOBAL_TASK_RECENT_FINISHED_LIMIT,
  GLOBAL_TASK_STATS_MAX_WINDOW_MS,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
  computeGlobalTaskCompletionStats,
  emptyGlobalTaskCompletionStats,
  isGlobalTaskAttentionNeeded,
  isGlobalTaskTerminalStatus,
  isGlobalTaskWithinSyncWindow,
  isNoAuditorSentinel,
  normalizeGlobalAuditHistory,
  normalizeGlobalChecklist,
  normalizeGlobalChecklistItems,
  normalizeGlobalTaskAuditSummary,
  normalizeGlobalTaskSchedulingSummary,
  pickGlobalTaskGroupMetadata,
  type GlobalTaskAccessScope,
  type GlobalTaskAuditHistoryEntry,
  type GlobalTaskAuditSummary,
  type GlobalTaskBrainSummary,
  type GlobalTaskChecklistItem,
  type GlobalTaskChecklistProgress,
  type GlobalTaskGroupMetadata,
  type GlobalTaskSchedulingSummary,
  type GlobalTaskServerSummary,
  type GlobalTaskShareRole,
  type GlobalTaskSnapshotResponse,
  type GlobalTaskSummaryRow,
} from '../../../shared/global-task-mode.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { isSubSessionName, isWorkerSessionName } from '../../../shared/session-scope.js';
import { TASK_PAIR_NO_AUDITOR } from '../../../shared/task-pair.js';
import {
  fallbackReadableSessionDisplay,
  isInternalSessionDisplayValue,
  pickReadableSessionDisplay,
} from '../../../shared/session-display.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { filterActiveUsers, isUserActive } from '../security/user-status.js';
import logger from '../util/logger.js';
import { maybeAutoIngestTaskPairReport } from '../work-reports/auto-ingest.js';
import type { Database } from './client.js';
import { getFullServersByUserId, type DbServer, type DbSession } from './queries.js';
import { listActiveSharesForUser, shareTargetSessionName } from './tab-sharing.js';

export interface GlobalTaskSummaryUpsertInput {
  serverId: string;
  taskId: string;
  projectName?: string;
  brainSession?: string;
  brainLabel?: string;
  title?: string;
  status: string;
  flags?: readonly string[];
  round?: number;
  checklist?: Partial<GlobalTaskChecklistProgress> | null;
  checklistItems?: readonly GlobalTaskChecklistItem[] | null;
  reworkCount?: number;
  auditHistory?: readonly GlobalTaskAuditHistoryEntry[] | null;
  hasChecklist?: boolean;
  executorLabel?: string;
  auditorLabel?: string;
  executorModel?: string;
  auditorModel?: string;
  auditor?: string;
  liveSummary?: string | null;
  lastAudit?: GlobalTaskAuditSummary | null;
  scheduling?: GlobalTaskSchedulingSummary | null;
  startedAt?: number;
  endedAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

interface RawSummaryRow {
  server_id: string;
  task_id: string;
  project_name: string;
  brain_session: string;
  brain_label: string;
  title: string;
  status: string;
  flags_json: string;
  round: number;
  checklist_total: number;
  checklist_implemented: number;
  checklist_audited: number;
  checklist_items_json?: string | null;
  rework_count?: number | string | null;
  audit_history_json?: string | null;
  executor_label: string | null;
  auditor_label: string | null;
  executor_model?: string | null;
  auditor_model?: string | null;
  auditor: string | null;
  live_summary: string | null;
  last_audit_json?: string | null;
  scheduling_json?: string | null;
  is_terminal: boolean | number;
  needs_attention: boolean | number;
  started_at?: number | string | null;
  ended_at?: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

export function parseTaskLastAuditJson(raw: string | null | undefined): GlobalTaskAuditSummary | undefined {
  if (!raw) return undefined;
  try {
    return normalizeGlobalTaskAuditSummary(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function parseTaskSchedulingJson(raw: string | null | undefined): GlobalTaskSchedulingSummary | undefined {
  if (!raw) return undefined;
  try {
    return normalizeGlobalTaskSchedulingSummary(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function parseTaskFlagsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

export function parseTaskChecklistItemsJson(raw: string | null | undefined): GlobalTaskChecklistItem[] | undefined {
  if (!raw) return undefined;
  try {
    return normalizeGlobalChecklistItems(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function parseTaskAuditHistoryJson(raw: string | null | undefined): GlobalTaskAuditHistoryEntry[] | undefined {
  if (!raw) return undefined;
  try {
    return normalizeGlobalAuditHistory(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

const parseLastAuditJson = parseTaskLastAuditJson;
const parseSchedulingJson = parseTaskSchedulingJson;
const parseFlagsJson = parseTaskFlagsJson;

function cleanStr(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanOptionalStr(value: string | null | undefined): string | undefined {
  const trimmed = cleanStr(value);
  return trimmed ? trimmed : undefined;
}

function cleanModelOptional(value: string | null | undefined): string | undefined {
  const trimmed = cleanOptionalStr(value);
  if (!trimmed || isNoAuditorSentinel(trimmed)) return undefined;
  return trimmed;
}

export interface ResolvedGlobalTaskServerAccess extends GlobalTaskGroupMetadata {
  server: DbServer;
  scope: 'full' | 'sessions';
  accessScope: GlobalTaskAccessScope;
  shareRole: GlobalTaskShareRole;
  hasDirectShare?: boolean;
  hasDirectServerShare?: boolean;
  directSharedBrainSessions?: Set<string>;
  hasOversightFull?: boolean;
  oversightBrainSessions?: Set<string>;
  allowedBrainSessions?: Set<string>;
  sessionRoles?: Map<string, GlobalTaskShareRole>;
}

function higherShareRole(a: GlobalTaskShareRole, b: GlobalTaskShareRole): GlobalTaskShareRole {
  const rank: Record<GlobalTaskShareRole, number> = { owner: 3, participant: 2, viewer: 1 };
  return rank[a] >= rank[b] ? a : b;
}

export function isRowAllowedByAccess(
  access: Pick<ResolvedGlobalTaskServerAccess, 'scope' | 'allowedBrainSessions'> | undefined,
  brainSession: string | null | undefined,
): boolean {
  if (!access) return false;
  if (access.scope === 'full') return true;
  const trimmed = typeof brainSession === 'string' ? brainSession.trim() : '';
  return Boolean(trimmed && access.allowedBrainSessions?.has(trimmed));
}

function buildMetaAccessFields(
  access: ResolvedGlobalTaskServerAccess,
  sessionName?: string,
): GlobalTaskGroupMetadata & {
  accessScope?: GlobalTaskAccessScope;
  shareRole?: GlobalTaskShareRole;
} {
  const effectiveRole = (sessionName ? access.sessionRoles?.get(sessionName) : undefined) ?? access.shareRole;
  const includeScope = access.accessScope !== 'owner' || effectiveRole !== 'owner';
  return {
    ...(includeScope ? { accessScope: access.accessScope, shareRole: effectiveRole } : {}),
    ...pickGlobalTaskGroupMetadata(access),
  };
}

function buildScopedSummaryPredicate(
  accesses: readonly ResolvedGlobalTaskServerAccess[],
  mutedSessionsByServer?: ReadonlyMap<string, ReadonlySet<string>>,
): { whereSql: string; params: unknown[]; hasAnyScope: boolean } {
  const fullUnmutedIds: string[] = [];
  const fullWithMuted: Array<{ serverId: string; muted: string[] }> = [];
  const scopedEntries: Array<{ serverId: string; sessions: string[] }> = [];
  for (const access of accesses) {
    const muted = mutedSessionsByServer?.get(access.server.id);
    if (access.scope === 'full') {
      if (muted && muted.size > 0) {
        fullWithMuted.push({ serverId: access.server.id, muted: [...muted] });
      } else {
        fullUnmutedIds.push(access.server.id);
      }
    } else {
      const sessions = [...(access.allowedBrainSessions ?? [])].filter((s) => !muted?.has(s));
      if (sessions.length > 0) {
        scopedEntries.push({ serverId: access.server.id, sessions });
      }
    }
  }
  if (fullUnmutedIds.length === 0 && fullWithMuted.length === 0 && scopedEntries.length === 0) {
    return { whereSql: '1 = 0', params: [], hasAnyScope: false };
  }
  if (scopedEntries.length === 0 && fullWithMuted.length === 0) {
    const placeholders = fullUnmutedIds.map((_, idx) => `$${idx + 1}`).join(', ');
    return { whereSql: `server_id IN (${placeholders})`, params: fullUnmutedIds, hasAnyScope: true };
  }
  const params: unknown[] = [];
  const clauses: string[] = [];
  if (fullUnmutedIds.length > 0) {
    const ph = fullUnmutedIds.map((id) => {
      params.push(id);
      return `$${params.length}`;
    }).join(', ');
    clauses.push(`server_id IN (${ph})`);
  }
  for (const entry of fullWithMuted) {
    params.push(entry.serverId);
    const srvPh = `$${params.length}`;
    const mutePh = entry.muted.map((s) => {
      params.push(s);
      return `$${params.length}`;
    }).join(', ');
    clauses.push(`(server_id = ${srvPh} AND brain_session NOT IN (${mutePh}))`);
  }
  for (const entry of scopedEntries) {
    params.push(entry.serverId);
    const srvPh = `$${params.length}`;
    const sesPh = entry.sessions.map((s) => {
      params.push(s);
      return `$${params.length}`;
    }).join(', ');
    clauses.push(`(server_id = ${srvPh} AND brain_session IN (${sesPh}))`);
  }
  return { whereSql: `(${clauses.join(' OR ')})`, params, hasAnyScope: true };
}

function parseMutedSessionsByServer(mutedProjectKeys?: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!mutedProjectKeys || mutedProjectKeys.length === 0) return out;
  for (const raw of mutedProjectKeys) {
    if (typeof raw !== 'string') continue;
    const sep = raw.indexOf('\u0000');
    if (sep <= 0) continue;
    const serverId = raw.slice(0, sep).trim();
    const sessionName = raw.slice(sep + 1).trim();
    if (!serverId || !sessionName) continue;
    let set = out.get(serverId);
    if (!set) {
      set = new Set<string>();
      out.set(serverId, set);
    }
    set.add(sessionName);
  }
  return out;
}

function isRowVisibleWithProjectMute(
  access: Pick<ResolvedGlobalTaskServerAccess, 'scope' | 'allowedBrainSessions'> | undefined,
  brainSession: string | null | undefined,
  mutedSessionsByServer?: ReadonlyMap<string, ReadonlySet<string>>,
  serverId?: string,
): boolean {
  if (!isRowAllowedByAccess(access, brainSession)) return false;
  if (!serverId || !mutedSessionsByServer) return true;
  const muted = mutedSessionsByServer.get(serverId);
  if (!muted || muted.size === 0) return true;
  const trimmed = typeof brainSession === 'string' ? brainSession.trim() : '';
  return !trimmed || !muted.has(trimmed);
}

function mapRawSummaryRow(
  row: RawSummaryRow,
  serverMeta: { name: string; online: boolean },
  brainLabelFallback?: string,
  brainProjectFallback?: string,
): GlobalTaskSummaryRow {
  const flags = parseFlagsJson(row.flags_json);
  const status = String(row.status || '');
  const brainSession = String(row.brain_session || '');
  const brainLabel = pickReadableSessionDisplay(
    [brainLabelFallback, row.brain_label, brainProjectFallback, row.project_name],
    brainSession,
  ) ?? fallbackReadableSessionDisplay(brainSession, { defaultLabel: 'Brain', workerLabel: 'Worker' });
  const rawExecutorLabel = cleanOptionalStr(row.executor_label);
  const executorLabel = rawExecutorLabel && !isInternalSessionDisplayValue(rawExecutorLabel)
    ? rawExecutorLabel
    : undefined;
  const auditor = cleanOptionalStr(row.auditor);
  const rawAuditorLabel = cleanOptionalStr(row.auditor_label);
  const auditorLabel = rawAuditorLabel && !isInternalSessionDisplayValue(rawAuditorLabel, auditor)
    ? rawAuditorLabel
    : undefined;
  const executorModel = cleanModelOptional(row.executor_model);
  const auditorModel = isNoAuditorSentinel(auditor) ? undefined : cleanModelOptional(row.auditor_model);
  const startedAt = typeof row.started_at === 'number' || (typeof row.started_at === 'string' && row.started_at !== '')
    ? (Number(row.started_at) || 0)
    : 0;
  const endedAt = typeof row.ended_at === 'number' || (typeof row.ended_at === 'string' && row.ended_at !== '')
    ? (Number(row.ended_at) || 0)
    : 0;
  const lastAudit = parseLastAuditJson(row.last_audit_json);
  const checklistItems = parseTaskChecklistItemsJson(row.checklist_items_json);
  const auditHistory = parseTaskAuditHistoryJson(row.audit_history_json);
  const hasReworkCount = row.rework_count !== undefined && row.rework_count !== null && Number.isFinite(Number(row.rework_count));
  const reworkCount = hasReworkCount ? Math.max(0, Math.floor(Number(row.rework_count))) : undefined;
  const isTerminal = row.is_terminal === true || row.is_terminal === 1 || isGlobalTaskTerminalStatus(status);
  const scheduling = !isTerminal ? parseSchedulingJson(row.scheduling_json) : undefined;
  return {
    serverId: String(row.server_id),
    serverName: serverMeta.name,
    serverOnline: serverMeta.online,
    projectName: String(row.project_name || ''),
    brainSession,
    brainLabel,
    taskId: String(row.task_id),
    title: String(row.title || ''),
    status,
    flags,
    round: Math.max(0, Number(row.round ?? 0) || 0),
    checklist: normalizeGlobalChecklist({
      total: Number(row.checklist_total ?? 0),
      implemented: Number(row.checklist_implemented ?? 0),
      audited: Number(row.checklist_audited ?? 0),
    }),
    ...(checklistItems ? { checklistItems } : {}),
    ...(reworkCount !== undefined ? { reworkCount } : {}),
    ...(auditHistory ? { auditHistory } : {}),
    ...(executorLabel ? { executorLabel } : {}),
    ...(auditorLabel ? { auditorLabel } : {}),
    ...(executorModel ? { executorModel } : {}),
    ...(auditorModel ? { auditorModel } : {}),
    ...(auditor ? { auditor } : {}),
    ...(cleanOptionalStr(row.live_summary) ? { liveSummary: cleanOptionalStr(row.live_summary) } : {}),
    ...(lastAudit ? { lastAudit } : {}),
    ...(scheduling ? { scheduling } : {}),
    ...(startedAt > 0 ? { startedAt } : {}),
    ...(endedAt > 0 ? { endedAt } : {}),
    createdAt: Number(row.created_at ?? 0) || 0,
    updatedAt: Number(row.updated_at ?? 0) || 0,
    isTerminal,
    needsAttention: row.needs_attention === true || row.needs_attention === 1 || isGlobalTaskAttentionNeeded(status, flags),
  };
}

export async function emitGlobalTaskPgNotify(db: Database | null | undefined, payloadJson: string): Promise<void> {
  if (!db) return;
  try {
    await db.execute('SELECT pg_notify($1, $2)', [GLOBAL_TASK_NOTIFY_CHANNEL, payloadJson]);
  } catch {
    // Non-PostgreSQL or embedded test databases degrade cleanly to in-process dispatch.
  }
}

export async function resolveAuthorizedFullServersForUser(db: Database, userId: string): Promise<DbServer[]> {
  const servers = await getFullServersByUserId(db, userId);
  return servers.filter((server) => server.revoked_at == null && server.node_role !== NODE_ROLE.CONTROLLED);
}

/**
 * Resolve ALL Global Task Mode server/session accesses for `userId`:
 * - Owned & team-group FULL servers (`owner`)
 * - Active `server_shares` (FULL server for `participant` / `viewer`)
 * - Active `session_shares` (`scope: 'sessions'`, scoped strictly to shared main Brain sessions)
 * - Optional plugin `resolveGlobalTaskExtraAccess` (strictly read-only `viewer` oversight unless direct share/owner grants more)
 *
 * Strictly excludes revoked/controlled servers, disabled actors, and disabled server owners.
 * NEVER widen `resolveAuthorizedFullServersForUser` with shares (control routes in `task-pairs.ts` rely on owner/member-only semantics).
 */
export interface ResolvedGlobalTaskAccessResult {
  accesses: ResolvedGlobalTaskServerAccess[];
  earliestExpiresAt: number | null;
}

interface ServerAccessAccumulator extends GlobalTaskGroupMetadata {
  server: DbServer;
  isOwner: boolean;
  serverShareRole?: GlobalTaskShareRole;
  sessionShareRoles: Map<string, GlobalTaskShareRole>;
  pluginFullRole?: 'viewer';
  pluginSessions: Set<string>;
}

/**
 * Resolve ALL Global Task Mode server/session accesses for `userId`:
 * - Owned & team-group FULL servers (`owner`)
 * - Active `server_shares` (FULL server for `participant` / `viewer`)
 * - Active `session_shares` (`scope: 'sessions'`, scoped strictly to shared main Brain sessions)
 * - Optional plugin `resolveGlobalTaskExtraAccess` (strictly read-only `viewer` oversight unless direct share/owner grants more)
 *
 * Strictly excludes revoked/controlled servers, disabled actors, and disabled server owners.
 * Merges overlapping grants order-independently with exact per-session overrides.
 * NEVER widen `resolveAuthorizedFullServersForUser` with shares (control routes in `task-pairs.ts` rely on owner/member-only semantics).
 */
export async function resolveGlobalTaskAccessDetailsForUser(
  db: Database,
  userId: string,
  now: number = Date.now(),
): Promise<ResolvedGlobalTaskAccessResult> {
  if (!userId || !(await isUserActive(db, userId))) return { accesses: [], earliestExpiresAt: null };

  const roleRank: Record<GlobalTaskShareRole, number> = { owner: 3, participant: 2, viewer: 1 };
  const accByServer = new Map<string, ServerAccessAccumulator>();
  const ensureAcc = (server: DbServer): ServerAccessAccumulator => {
    let acc = accByServer.get(server.id);
    if (!acc) {
      acc = {
        server,
        isOwner: false,
        sessionShareRoles: new Map<string, GlobalTaskShareRole>(),
        pluginSessions: new Set<string>(),
      };
      accByServer.set(server.id, acc);
    }
    return acc;
  };

  const ownedOrTeamServers = await resolveAuthorizedFullServersForUser(db, userId);
  const nonSelfOwnedOwnerIds = [...new Set(
    ownedOrTeamServers.filter((s) => s.user_id !== userId).map((s) => s.user_id),
  )];
  const activeNonSelfOwners = nonSelfOwnedOwnerIds.length > 0
    ? await filterActiveUsers(db, nonSelfOwnedOwnerIds)
    : new Set<string>();

  for (const s of ownedOrTeamServers) {
    if (s.user_id !== userId && !activeNonSelfOwners.has(s.user_id)) continue;
    const acc = ensureAcc(s);
    acc.isOwner = true;
  }

  const isUndefinedTableError = (err: unknown): boolean => {
    const code = typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '').trim()
      : '';
    if (code) return code === '42P01';
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /\bno such table:\s*[\w."]+/i.test(msg)
      || /\brelation\s+["']?[\w.]+["']?\s+does not exist\b/i.test(msg);
  };

  const activeShares = await listActiveSharesForUser(db, userId, now).catch((err) => {
    if (!isUndefinedTableError(err)) {
      logger.warn({ err, userId }, 'Failed to list active shares for Global Task Mode');
    }
    return [];
  });
  const relevantShares = activeShares.filter((share) => {
    if (share.target.kind === 'server') return true;
    if (share.target.kind === 'main') {
      const sessionName = shareTargetSessionName(share.target);
      return Boolean(sessionName && !sessionName.startsWith('deck_sub_'));
    }
    return false;
  });

  const plugin = getLoadedEnterpriseServerPlugin();
  const extraEntries = plugin?.resolveGlobalTaskExtraAccess
    ? await plugin.resolveGlobalTaskExtraAccess(db, userId, now).catch((err) => {
        if (!isUndefinedTableError(err)) {
          logger.warn({ err, userId }, 'Failed to resolve plugin extra access for Global Task Mode');
        }
        return [];
      })
    : [];

  const missingServerIds = [...new Set([
    ...relevantShares.map((s) => s.serverId),
    ...extraEntries.map((e) => e.serverId),
  ])].filter((id) => Boolean(id) && !accByServer.has(id));

  const extraServerMap = new Map<string, DbServer>();
  if (missingServerIds.length > 0) {
    const serverRows = await db.query<DbServer>(
      'SELECT * FROM servers WHERE id = ANY($1::text[])',
      [missingServerIds],
    );
    const validRows = serverRows.filter((s) => s.revoked_at == null && s.node_role !== NODE_ROLE.CONTROLLED);
    const ownerIds = [...new Set(validRows.map((s) => s.user_id).filter((id) => id !== userId))];
    const activeOwners = ownerIds.length > 0 ? await filterActiveUsers(db, ownerIds) : new Set<string>();
    for (const s of validRows) {
      if (s.user_id !== userId && !activeOwners.has(s.user_id)) continue;
      extraServerMap.set(s.id, s);
    }
  }

  let earliestExpiresAt: number | null = null;
  for (const share of relevantShares) {
    const server = accByServer.get(share.serverId)?.server ?? extraServerMap.get(share.serverId);
    if (!server) continue;
    const acc = ensureAcc(server);
    if (typeof share.expiresAt === 'number' && Number.isFinite(share.expiresAt) && share.expiresAt > 0) {
      earliestExpiresAt = earliestExpiresAt === null
        ? share.expiresAt
        : Math.min(earliestExpiresAt, share.expiresAt);
    }
    if (acc.isOwner) continue;

    const role: GlobalTaskShareRole = share.role === 'participant' ? 'participant' : 'viewer';
    if (share.target.kind === 'server') {
      acc.serverShareRole = acc.serverShareRole ? higherShareRole(acc.serverShareRole, role) : role;
      continue;
    }

    const sessionName = shareTargetSessionName(share.target);
    if (!sessionName) continue;
    const prevRole = acc.sessionShareRoles.get(sessionName);
    acc.sessionShareRoles.set(sessionName, prevRole ? higherShareRole(prevRole, role) : role);
  }

  for (const extra of extraEntries) {
    const serverId = cleanStr(extra.serverId);
    if (!serverId) continue;
    const server = accByServer.get(serverId)?.server ?? extraServerMap.get(serverId);
    if (!server) continue;
    const acc = ensureAcc(server);

    const groupId = cleanOptionalStr(extra.groupId);
    const groupName = cleanOptionalStr(extra.groupName);
    if (groupId && !acc.groupId) acc.groupId = groupId;
    if (groupName && !acc.groupName) acc.groupName = groupName;
    const parentGroupId = cleanOptionalStr(extra.parentGroupId);
    if (groupId && groupId === acc.groupId && parentGroupId) {
      acc.parentGroupId ??= parentGroupId;
      if (parentGroupId === acc.parentGroupId) {
        acc.parentGroupName ??= cleanOptionalStr(extra.parentGroupName);
      }
    }
    if (groupId && groupId === acc.groupId && !acc.groupAncestors && Array.isArray(extra.groupAncestors) && extra.groupAncestors.length > 0) {
      const sanitized = pickGlobalTaskGroupMetadata({ groupId: acc.groupId, groupAncestors: extra.groupAncestors });
      if (sanitized.groupAncestors) acc.groupAncestors = sanitized.groupAncestors;
    }
    if (acc.server.user_id !== userId && !acc.ownerLabel) {
      const ownerLabel = cleanOptionalStr(extra.ownerLabel);
      if (ownerLabel) acc.ownerLabel = ownerLabel;
    }
    if (acc.isOwner) continue;

    if (extra.scope === 'full') {
      acc.pluginFullRole = 'viewer';
      continue;
    }

    const cleanSessions = [...new Set(
      (extra.allowedBrainSessions ?? []).map((s) => cleanStr(s)).filter((s) => Boolean(s) && !s.startsWith('deck_sub_')),
    )];
    for (const ses of cleanSessions) {
      acc.pluginSessions.add(ses);
    }
  }

  const missingOwnerLabelUserIds = [...new Set(
    [...accByServer.values()]
      .filter((acc) => acc.server.user_id !== userId && !acc.ownerLabel && Boolean(cleanStr(acc.server.user_id)))
      .map((acc) => acc.server.user_id),
  )];
  if (missingOwnerLabelUserIds.length > 0) {
    const ownerLabelByUserId = new Map<string, string>();
    try {
      const userRows = await db.query<{ id: string; display_name?: string | null; username?: string | null }>(
        'SELECT id, display_name, username FROM users WHERE id = ANY($1::text[])',
        [missingOwnerLabelUserIds],
      );
      if (Array.isArray(userRows)) {
        for (const u of userRows) {
          const uid = cleanStr(u?.id);
          if (!uid) continue;
          const label = cleanOptionalStr(u.display_name) ?? cleanOptionalStr(u.username);
          if (label) ownerLabelByUserId.set(uid, label);
        }
      }
    } catch (err) {
      if (!isUndefinedTableError(err)) {
        logger.warn({ err, userId }, 'Failed to resolve owner labels for Global Task Mode');
      }
    }
    for (const acc of accByServer.values()) {
      if (acc.server.user_id !== userId && !acc.ownerLabel) {
        const label = ownerLabelByUserId.get(acc.server.user_id);
        if (label) acc.ownerLabel = label;
      }
    }
  }

  const accesses: ResolvedGlobalTaskServerAccess[] = [];
  for (const acc of accByServer.values()) {
    const rawGroupFields = pickGlobalTaskGroupMetadata(acc);
    const groupFields = acc.server.user_id === userId && rawGroupFields.ownerLabel
      ? (({ ownerLabel: _omit, ...rest }) => rest)(rawGroupFields)
      : rawGroupFields;
    if (acc.isOwner) {
      accesses.push({
        server: acc.server,
        scope: 'full',
        accessScope: 'owner',
        shareRole: 'owner',
        ...groupFields,
      });
      continue;
    }

    if (acc.serverShareRole || acc.pluginFullRole) {
      const baseRole: GlobalTaskShareRole = acc.serverShareRole ?? acc.pluginFullRole ?? 'viewer';
      const accessScope: GlobalTaskAccessScope = acc.serverShareRole ? 'server_share' : 'org_oversight';
      const hasDirectServerShare = Boolean(acc.serverShareRole);
      const directSharedBrainSessions = acc.sessionShareRoles.size > 0
        ? new Set(acc.sessionShareRoles.keys())
        : undefined;
      const hasDirectShare = hasDirectServerShare || Boolean(directSharedBrainSessions);
      const hasOversightFull = Boolean(acc.pluginFullRole);
      const oversightBrainSessions = !hasOversightFull && acc.pluginSessions.size > 0
        ? new Set(acc.pluginSessions)
        : undefined;
      const sessionRoles = new Map<string, GlobalTaskShareRole>();
      for (const [ses, role] of acc.sessionShareRoles) {
        if (roleRank[role] > roleRank[baseRole]) {
          sessionRoles.set(ses, role);
        }
      }
      accesses.push({
        server: acc.server,
        scope: 'full',
        accessScope,
        shareRole: baseRole,
        ...(hasDirectShare ? { hasDirectShare: true } : {}),
        ...(hasDirectServerShare ? { hasDirectServerShare: true } : {}),
        ...(directSharedBrainSessions ? { directSharedBrainSessions } : {}),
        ...(hasOversightFull ? { hasOversightFull: true } : {}),
        ...(oversightBrainSessions ? { oversightBrainSessions } : {}),
        ...(sessionRoles.size > 0 ? { sessionRoles } : {}),
        ...groupFields,
      });
      continue;
    }

    const allowedBrainSessions = new Set<string>([
      ...acc.sessionShareRoles.keys(),
      ...acc.pluginSessions,
    ]);
    if (allowedBrainSessions.size === 0) continue;

    const sessionRoles = new Map<string, GlobalTaskShareRole>();
    let summaryRole: GlobalTaskShareRole = 'viewer';
    for (const ses of allowedBrainSessions) {
      const role = acc.sessionShareRoles.get(ses) ?? 'viewer';
      sessionRoles.set(ses, role);
      summaryRole = higherShareRole(summaryRole, role);
    }
    const directSharedBrainSessions = acc.sessionShareRoles.size > 0
      ? new Set(acc.sessionShareRoles.keys())
      : undefined;
    const oversightBrainSessions = acc.pluginSessions.size > 0
      ? new Set(acc.pluginSessions)
      : undefined;
    const hasDirectShare = Boolean(directSharedBrainSessions);
    const accessScope: GlobalTaskAccessScope = hasDirectShare ? 'session_share' : 'org_oversight';
    accesses.push({
      server: acc.server,
      scope: 'sessions',
      accessScope,
      shareRole: summaryRole,
      ...(hasDirectShare ? { hasDirectShare: true } : {}),
      ...(directSharedBrainSessions ? { directSharedBrainSessions } : {}),
      ...(oversightBrainSessions ? { oversightBrainSessions } : {}),
      allowedBrainSessions,
      sessionRoles,
      ...groupFields,
    });
  }

  return { accesses, earliestExpiresAt };
}

export async function resolveGlobalTaskAccessForUser(
  db: Database,
  userId: string,
  now: number = Date.now(),
): Promise<ResolvedGlobalTaskServerAccess[]> {
  const { accesses } = await resolveGlobalTaskAccessDetailsForUser(db, userId, now);
  return accesses;
}

export async function getServerMetaForGlobalTask(
  db: Database,
  serverId: string,
): Promise<{ id: string; name: string; online: boolean } | null> {
  const row = await db.queryOne<{ id: string; name: string; status: string; node_role?: string | null; revoked_at?: number | null }>(
    'SELECT id, name, status, node_role, revoked_at FROM servers WHERE id = $1',
    [serverId],
  );
  if (!row || row.revoked_at != null || row.node_role === NODE_ROLE.CONTROLLED) return null;
  return {
    id: row.id,
    name: row.name || row.id,
    online: row.status === 'online',
  };
}

export function hasGlobalTaskSummaryChanged(
  prev: GlobalTaskSummaryRow | null,
  next: GlobalTaskSummaryRow,
): boolean {
  if (!prev) return true;
  if (
    prev.status !== next.status
    || prev.round !== next.round
    || prev.title !== next.title
    || prev.projectName !== next.projectName
    || prev.brainSession !== next.brainSession
    || prev.brainLabel !== next.brainLabel
    || prev.liveSummary !== next.liveSummary
    || prev.executorLabel !== next.executorLabel
    || prev.auditorLabel !== next.auditorLabel
    || prev.executorModel !== next.executorModel
    || prev.auditorModel !== next.auditorModel
    || prev.auditor !== next.auditor
    || prev.isTerminal !== next.isTerminal
    || prev.needsAttention !== next.needsAttention
    || prev.startedAt !== next.startedAt
    || prev.endedAt !== next.endedAt
    || prev.updatedAt !== next.updatedAt
    || prev.checklist.total !== next.checklist.total
    || prev.checklist.implemented !== next.checklist.implemented
    || prev.checklist.audited !== next.checklist.audited
    || (prev.reworkCount ?? 0) !== (next.reworkCount ?? 0)
    || JSON.stringify(prev.checklistItems ?? null) !== JSON.stringify(next.checklistItems ?? null)
    || JSON.stringify(prev.auditHistory ?? null) !== JSON.stringify(next.auditHistory ?? null)
    || JSON.stringify(prev.lastAudit ?? null) !== JSON.stringify(next.lastAudit ?? null)
    || JSON.stringify(prev.scheduling ?? null) !== JSON.stringify(next.scheduling ?? null)
  ) {
    return true;
  }
  if (prev.flags.length !== next.flags.length) return true;
  for (let i = 0; i < prev.flags.length; i += 1) {
    if (prev.flags[i] !== next.flags[i]) return true;
  }
  return false;
}

export async function upsertGlobalTaskSummaryWithChange(
  db: Database,
  input: GlobalTaskSummaryUpsertInput,
): Promise<{ row: GlobalTaskSummaryRow | null; changed: boolean }> {
  const serverId = cleanStr(input.serverId);
  const taskId = cleanStr(input.taskId);
  const status = cleanStr(input.status);
  if (!serverId || !taskId || !status) return { row: null, changed: false };

  const prev = await getGlobalTaskSummaryForServerTask(db, serverId, taskId);

  const projectName = cleanStr(input.projectName);
  const brainSession = cleanStr(input.brainSession);
  const brainLabel = cleanStr(input.brainLabel);
  const title = cleanStr(input.title);
  const hasFlags = input.flags !== undefined;
  const cleanFlags = hasFlags
    ? [...new Set((input.flags ?? []).map((f) => cleanStr(f)).filter(Boolean))]
    : [];
  const flagsJson = hasFlags ? JSON.stringify(cleanFlags) : '';
  const round = Math.max(0, Math.floor(Number(input.round ?? 0) || 0));
  const hasExplicitChecklist = input.hasChecklist ?? (
    input.checklist != null
    && typeof input.checklist === 'object'
    && typeof input.checklist.total === 'number' && Number.isFinite(input.checklist.total)
    && typeof input.checklist.implemented === 'number' && Number.isFinite(input.checklist.implemented)
    && typeof input.checklist.audited === 'number' && Number.isFinite(input.checklist.audited)
  );
  const checklist = normalizeGlobalChecklist(input.checklist);
  const checklistTotal = hasExplicitChecklist ? checklist.total : 0;
  const checklistImplemented = hasExplicitChecklist ? checklist.implemented : 0;
  const checklistAudited = hasExplicitChecklist ? checklist.audited : 0;
  const normalizedChecklistItems = input.checklistItems === undefined
    ? undefined
    : (input.checklistItems === null ? null : (normalizeGlobalChecklistItems(input.checklistItems) ?? []));
  const checklistItemsParam = normalizedChecklistItems === undefined
    ? ''
    : (normalizedChecklistItems === null ? '__NULL__' : JSON.stringify(normalizedChecklistItems));
  const reworkCountParam = typeof input.reworkCount === 'number' && Number.isFinite(input.reworkCount) && input.reworkCount >= 0
    ? Math.floor(input.reworkCount)
    : -1;
  const normalizedAuditHistory = input.auditHistory === undefined
    ? undefined
    : (input.auditHistory === null ? null : (normalizeGlobalAuditHistory(input.auditHistory) ?? []));
  const auditHistoryParam = normalizedAuditHistory === undefined
    ? ''
    : (normalizedAuditHistory === null ? '__NULL__' : JSON.stringify(normalizedAuditHistory));
  const executorLabel = cleanOptionalStr(input.executorLabel) ?? '';
  const auditorLabel = cleanOptionalStr(input.auditorLabel) ?? '';
  const auditor = cleanOptionalStr(input.auditor) ?? '';
  const executorModel = cleanModelOptional(input.executorModel) ?? '';
  const auditorModel = isNoAuditorSentinel(auditor) ? '' : (cleanModelOptional(input.auditorModel) ?? '');
  const liveSummary = input.liveSummary === null
    ? '__NULL__'
    : (cleanOptionalStr(input.liveSummary) ?? '');
  const normalizedLastAudit = input.lastAudit === undefined
    ? undefined
    : (input.lastAudit === null ? null : (normalizeGlobalTaskAuditSummary(input.lastAudit) ?? null));
  const lastAuditParam = normalizedLastAudit === undefined
    ? ''
    : (normalizedLastAudit === null ? '__NULL__' : JSON.stringify(normalizedLastAudit));
  const isTerminal = isGlobalTaskTerminalStatus(status);
  const normalizedScheduling = input.scheduling === undefined
    ? undefined
    : (input.scheduling === null ? null : (normalizeGlobalTaskSchedulingSummary(input.scheduling) ?? null));
  const schedulingParam = isTerminal
    ? '__NULL__'
    : normalizedScheduling === undefined
      ? ''
      : (normalizedScheduling === null ? '__NULL__' : JSON.stringify(normalizedScheduling));
  const statusNeedsAttention = isGlobalTaskAttentionNeeded(status, cleanFlags);
  const now = Date.now();
  const createdAt = Math.max(0, Math.floor(Number(input.createdAt ?? 0) || 0));
  const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) && input.startedAt > 0
    ? Math.floor(input.startedAt)
    : 0;
  const endedAt = typeof input.endedAt === 'number' && Number.isFinite(input.endedAt) && input.endedAt > 0
    ? Math.floor(input.endedAt)
    : 0;
  const hasExplicitUpdatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt > 0;
  const updatedAt = hasExplicitUpdatedAt
    ? Math.floor(input.updatedAt as number)
    : (prev && prev.status === status && prev.updatedAt > 0 ? prev.updatedAt : now);

  if (
    isTerminal
    && (!prev || prev.isTerminal)
    && !isGlobalTaskWithinSyncWindow({ isTerminal: true, status, updatedAt }, now)
  ) {
    return { row: null, changed: false };
  }

  await db.execute(
    `INSERT INTO global_task_pair_summaries (
      server_id, task_id, project_name, brain_session, brain_label, title,
      status, flags_json, round,
      checklist_total, checklist_implemented, checklist_audited,
      executor_label, auditor_label, auditor, live_summary,
      is_terminal, needs_attention, created_at, updated_at, started_at, ended_at,
      executor_model, auditor_model, last_audit_json, scheduling_json, checklist_items_json,
      rework_count, audit_history_json
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      $7, CASE WHEN $8 = '' THEN '[]' ELSE $8 END, $9,
      $10, $11, $12,
      NULLIF($13, ''), NULLIF($14, ''), NULLIF($15, ''),
      CASE WHEN $16 = '' OR $16 = '__NULL__' THEN NULL ELSE $16 END,
      $17, $18, $19, $20, $21, $22,
      NULLIF($23, ''), NULLIF($24, ''),
      CASE WHEN $25 = '' OR $25 = '__NULL__' THEN NULL ELSE $25 END,
      CASE WHEN $26 = '' OR $26 = '__NULL__' THEN NULL ELSE $26 END,
      CASE WHEN $28 = '' OR $28 = '__NULL__' THEN NULL ELSE $28 END,
      CASE WHEN $29 >= 0 THEN $29 ELSE NULL END,
      CASE WHEN $30 = '' OR $30 = '__NULL__' THEN NULL ELSE $30 END
    )
    ON CONFLICT (server_id, task_id) DO UPDATE SET
      project_name = CASE WHEN excluded.project_name <> '' THEN excluded.project_name ELSE global_task_pair_summaries.project_name END,
      brain_session = CASE WHEN excluded.brain_session <> '' THEN excluded.brain_session ELSE global_task_pair_summaries.brain_session END,
      brain_label = CASE WHEN excluded.brain_label <> '' THEN excluded.brain_label ELSE global_task_pair_summaries.brain_label END,
      title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE global_task_pair_summaries.title END,
      status = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at THEN excluded.status ELSE global_task_pair_summaries.status END,
      flags_json = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at AND $8 <> '' THEN excluded.flags_json ELSE global_task_pair_summaries.flags_json END,
      round = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at AND (excluded.round > 0 OR global_task_pair_summaries.round = 0) THEN excluded.round ELSE global_task_pair_summaries.round END,
      checklist_total = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at AND $27 = 1 THEN excluded.checklist_total ELSE global_task_pair_summaries.checklist_total END,
      checklist_implemented = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at AND $27 = 1 THEN excluded.checklist_implemented ELSE global_task_pair_summaries.checklist_implemented END,
      checklist_audited = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at AND $27 = 1 THEN excluded.checklist_audited ELSE global_task_pair_summaries.checklist_audited END,
      checklist_items_json = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.checklist_items_json
        WHEN $28 = '__NULL__' THEN NULL
        WHEN $28 <> '' THEN $28
        ELSE global_task_pair_summaries.checklist_items_json
      END,
      rework_count = CASE
        WHEN excluded.updated_at >= global_task_pair_summaries.updated_at AND $29 >= 0 THEN $29
        ELSE global_task_pair_summaries.rework_count
      END,
      audit_history_json = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.audit_history_json
        WHEN $30 = '__NULL__' THEN NULL
        WHEN $30 <> '' THEN $30
        ELSE global_task_pair_summaries.audit_history_json
      END,
      executor_label = COALESCE(excluded.executor_label, global_task_pair_summaries.executor_label),
      auditor_label = COALESCE(excluded.auditor_label, global_task_pair_summaries.auditor_label),
      auditor = COALESCE(excluded.auditor, global_task_pair_summaries.auditor),
      executor_model = COALESCE(excluded.executor_model, global_task_pair_summaries.executor_model),
      auditor_model = CASE
        WHEN excluded.auditor IN ('${TASK_PAIR_NO_AUDITOR}', '__none__') THEN NULL
        ELSE COALESCE(excluded.auditor_model, global_task_pair_summaries.auditor_model)
      END,
      live_summary = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.live_summary
        WHEN $16 = '__NULL__' THEN NULL
        WHEN $16 <> '' THEN $16
        ELSE global_task_pair_summaries.live_summary
      END,
      last_audit_json = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.last_audit_json
        WHEN $25 = '__NULL__' THEN NULL
        WHEN $25 <> '' THEN $25
        ELSE global_task_pair_summaries.last_audit_json
      END,
      scheduling_json = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.scheduling_json
        WHEN excluded.is_terminal THEN NULL
        WHEN $26 = '__NULL__' THEN NULL
        WHEN $26 <> '' THEN $26
        ELSE global_task_pair_summaries.scheduling_json
      END,
      is_terminal = CASE WHEN excluded.updated_at >= global_task_pair_summaries.updated_at THEN excluded.is_terminal ELSE global_task_pair_summaries.is_terminal END,
      needs_attention = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.needs_attention
        WHEN $8 <> '' THEN excluded.needs_attention
        WHEN excluded.is_terminal THEN FALSE
        WHEN excluded.needs_attention THEN TRUE
        ELSE global_task_pair_summaries.needs_attention
      END,
      created_at = CASE
        WHEN global_task_pair_summaries.created_at > 0 AND excluded.created_at > 0
          THEN CASE WHEN excluded.created_at < global_task_pair_summaries.created_at THEN excluded.created_at ELSE global_task_pair_summaries.created_at END
        WHEN excluded.created_at > 0 THEN excluded.created_at
        ELSE global_task_pair_summaries.created_at
      END,
      updated_at = CASE
        WHEN excluded.updated_at > global_task_pair_summaries.updated_at THEN excluded.updated_at
        ELSE global_task_pair_summaries.updated_at
      END,
      started_at = COALESCE(global_task_pair_summaries.started_at, excluded.started_at),
      ended_at = CASE
        WHEN excluded.updated_at < global_task_pair_summaries.updated_at THEN global_task_pair_summaries.ended_at
        WHEN excluded.is_terminal THEN COALESCE(excluded.ended_at, global_task_pair_summaries.ended_at)
        ELSE NULL
      END`,
    [
      serverId,
      taskId,
      projectName,
      brainSession,
      brainLabel,
      title,
      status,
      flagsJson,
      round,
      checklistTotal,
      checklistImplemented,
      checklistAudited,
      executorLabel,
      auditorLabel,
      auditor,
      liveSummary,
      isTerminal,
      statusNeedsAttention,
      createdAt || updatedAt,
      updatedAt,
      startedAt > 0 ? startedAt : null,
      endedAt > 0 ? endedAt : null,
      executorModel,
      auditorModel,
      lastAuditParam,
      schedulingParam,
      hasExplicitChecklist ? 1 : 0,
      checklistItemsParam,
      reworkCountParam,
      auditHistoryParam,
    ],
  );

  const next = await getGlobalTaskSummaryForServerTask(db, serverId, taskId);
  if (!next) return { row: null, changed: false };
  await maybeAutoIngestTaskPairReport(db, { serverId, prevRow: prev, nextRow: next });
  return { row: next, changed: hasGlobalTaskSummaryChanged(prev, next) };
}

export async function upsertGlobalTaskSummary(
  db: Database,
  input: GlobalTaskSummaryUpsertInput,
): Promise<GlobalTaskSummaryRow | null> {
  const { row } = await upsertGlobalTaskSummaryWithChange(db, input);
  return row;
}

export async function upsertGlobalTaskSummariesBatchChanges(
  db: Database,
  serverId: string,
  rows: readonly GlobalTaskSummaryUpsertInput[],
): Promise<{ saved: GlobalTaskSummaryRow[]; changed: GlobalTaskSummaryRow[] }> {
  if (rows.length === 0) return { saved: [], changed: [] };
  const saved: GlobalTaskSummaryRow[] = [];
  const changed: GlobalTaskSummaryRow[] = [];
  for (const row of rows) {
    const res = await upsertGlobalTaskSummaryWithChange(db, { ...row, serverId });
    if (res.row) {
      saved.push(res.row);
      if (res.changed) changed.push(res.row);
    }
  }
  return { saved, changed };
}

export async function upsertGlobalTaskSummariesBatch(
  db: Database,
  serverId: string,
  rows: readonly GlobalTaskSummaryUpsertInput[],
): Promise<GlobalTaskSummaryRow[]> {
  const { saved } = await upsertGlobalTaskSummariesBatchChanges(db, serverId, rows);
  return saved;
}

async function enrichSchedulingCompletedDeps(
  db: Database,
  tasks: GlobalTaskSummaryRow[],
  knownStatusByKey?: ReadonlyMap<string, string>,
  accessByServerId?: ReadonlyMap<string, ResolvedGlobalTaskServerAccess>,
  depBrainSessionByKey?: Map<string, string>,
): Promise<void> {
  const waitingTasks = tasks.filter((task) => !task.isTerminal && task.scheduling?.dependsOn?.length);
  if (waitingTasks.length === 0) return;

  const missingDepsByServer = new Map<string, Set<string>>();
  for (const task of waitingTasks) {
    const scheduling = task.scheduling!;
    const dependsOn = scheduling.dependsOn!;
    const completedSet = new Set(scheduling.completedDepIds ?? []);
    let mutated = false;
    for (const depId of dependsOn) {
      const knownStatus = knownStatusByKey?.get(`${task.serverId}\u0000${depId}`);
      if (knownStatus !== undefined) {
        if (knownStatus === 'done' && !completedSet.has(depId)) {
          completedSet.add(depId);
          mutated = true;
        } else if (knownStatus !== 'done' && completedSet.has(depId)) {
          completedSet.delete(depId);
          mutated = true;
        }
        continue;
      }
      let set = missingDepsByServer.get(task.serverId);
      if (!set) {
        set = new Set<string>();
        missingDepsByServer.set(task.serverId, set);
      }
      set.add(depId);
    }
    if (mutated) {
      const nextCompleted = dependsOn.filter((id) => completedSet.has(id));
      task.scheduling = {
        ...scheduling,
        ...(nextCompleted.length > 0 ? { completedDepIds: nextCompleted } : { completedDepIds: undefined }),
      };
      if (nextCompleted.length === 0) delete task.scheduling.completedDepIds;
    }
  }

  if (missingDepsByServer.size === 0) return;
  const missingServerIds = [...missingDepsByServer.keys()];
  const missingTaskIds = [...new Set([...missingDepsByServer.values()].flatMap((set) => [...set]))];
  const srvPlaceholders = missingServerIds.map((_, idx) => `$${idx + 1}`).join(', ');
  const tskPlaceholders = missingTaskIds.map((_, idx) => `$${missingServerIds.length + idx + 1}`).join(', ');
  const needsSessionColumn = Boolean(
    accessByServerId && missingServerIds.some((id) => accessByServerId.get(id)?.scope === 'sessions'),
  );
  const depRows = await db.query<{ server_id: string; task_id: string; status: string; brain_session?: string | null }>(
    `SELECT server_id, task_id, status${needsSessionColumn ? ', brain_session' : ''}
       FROM global_task_pair_summaries
      WHERE server_id IN (${srvPlaceholders})
        AND task_id IN (${tskPlaceholders})`,
    [...missingServerIds, ...missingTaskIds],
  );
  const queriedStatusByKey = new Map<string, string>();
  for (const row of depRows) {
    const depKey = `${row.server_id}\u0000${row.task_id}`;
    const cleanBrain = cleanOptionalStr(row.brain_session);
    if (cleanBrain && depBrainSessionByKey) {
      depBrainSessionByKey.set(depKey, cleanBrain);
    }
    if (accessByServerId) {
      const access = accessByServerId.get(row.server_id);
      if (access && access.scope === 'sessions' && !isRowAllowedByAccess(access, row.brain_session)) {
        continue;
      }
    }
    queriedStatusByKey.set(depKey, String(row.status || ''));
  }

  for (const task of waitingTasks) {
    const scheduling = task.scheduling!;
    const dependsOn = scheduling.dependsOn!;
    const completedSet = new Set(scheduling.completedDepIds ?? []);
    let mutated = false;
    for (const depId of dependsOn) {
      if (knownStatusByKey?.has(`${task.serverId}\u0000${depId}`)) continue;
      const queriedStatus = queriedStatusByKey.get(`${task.serverId}\u0000${depId}`);
      if (queriedStatus === undefined) continue;
      if (queriedStatus === 'done' && !completedSet.has(depId)) {
        completedSet.add(depId);
        mutated = true;
      } else if (queriedStatus !== 'done' && completedSet.has(depId)) {
        completedSet.delete(depId);
        mutated = true;
      }
    }
    if (mutated) {
      const nextCompleted = dependsOn.filter((id) => completedSet.has(id));
      task.scheduling = {
        ...scheduling,
        ...(nextCompleted.length > 0 ? { completedDepIds: nextCompleted } : {}),
      };
      if (nextCompleted.length === 0) delete task.scheduling.completedDepIds;
    }
  }
}

/**
 * Project `task.scheduling` strictly for each recipient's authorized Brain sessions.
 * For `scope: 'sessions'` recipients, strips unshared or unattributed dependency IDs,
 * titles, and completion IDs while preserving the task's own waiting state (`hiddenDependencyCount`
 * when dependencies exist but are hidden). Leaves `scope: 'full'` recipients untouched.
 */
export async function projectTasksSchedulingForAccess(
  db: Database | null | undefined,
  tasks: GlobalTaskSummaryRow[],
  accessByServerId: ReadonlyMap<string, Pick<ResolvedGlobalTaskServerAccess, 'scope' | 'allowedBrainSessions'>>,
  preloadedDepBrainSessionByKey?: ReadonlyMap<string, string>,
): Promise<GlobalTaskSummaryRow[]> {
  const narrowedTargets: GlobalTaskSummaryRow[] = [];
  for (const task of tasks) {
    if (!task.scheduling) continue;
    const access = accessByServerId.get(task.serverId);
    if (!access || access.scope !== 'sessions') continue;
    const hasDeps = Boolean(
      task.scheduling.dependsOn?.length
      || task.scheduling.completedDepIds?.length
      || (task.scheduling.dependencyTitles && Object.keys(task.scheduling.dependencyTitles).length > 0),
    );
    if (hasDeps) narrowedTargets.push(task);
  }
  if (narrowedTargets.length === 0) return tasks;

  const brainByKey = new Map<string, string>(preloadedDepBrainSessionByKey ?? []);
  for (const task of tasks) {
    if (task.brainSession) {
      brainByKey.set(`${task.serverId}\u0000${task.taskId}`, task.brainSession);
    }
  }

  const missingServerIds = new Set<string>();
  const missingTaskIds = new Set<string>();
  for (const task of narrowedTargets) {
    const s = task.scheduling!;
    const allIds = new Set<string>([
      ...(s.dependsOn ?? []),
      ...(s.completedDepIds ?? []),
      ...Object.keys(s.dependencyTitles ?? {}),
    ]);
    for (const depId of allIds) {
      if (!brainByKey.has(`${task.serverId}\u0000${depId}`)) {
        missingServerIds.add(task.serverId);
        missingTaskIds.add(depId);
      }
    }
  }

  if (missingServerIds.size > 0 && missingTaskIds.size > 0 && db) {
    const srvArr = [...missingServerIds];
    const tskArr = [...missingTaskIds];
    const srvPh = srvArr.map((_, idx) => `$${idx + 1}`).join(', ');
    const tskPh = tskArr.map((_, idx) => `$${srvArr.length + idx + 1}`).join(', ');
    const rows = await db.query<{ server_id: string; task_id: string; status: string; brain_session?: string | null }>(
      `SELECT server_id, task_id, status, brain_session
         FROM global_task_pair_summaries
        WHERE server_id IN (${srvPh})
          AND task_id IN (${tskPh})`,
      [...srvArr, ...tskArr],
    );
    for (const row of rows) {
      const cleanBrain = cleanOptionalStr(row.brain_session);
      if (cleanBrain) {
        brainByKey.set(`${row.server_id}\u0000${row.task_id}`, cleanBrain);
      }
    }
  }

  return tasks.map((task) => {
    const s = task.scheduling;
    if (!s) return task;
    const access = accessByServerId.get(task.serverId);
    if (!access || access.scope !== 'sessions') return task;

    const isDepVisible = (depId: string): boolean => {
      const depBrain = brainByKey.get(`${task.serverId}\u0000${depId}`);
      if (!depBrain) return false;
      return isRowAllowedByAccess(access, depBrain);
    };

    const origDeps = s.dependsOn ?? [];
    const nextDependsOn = origDeps.filter(isDepVisible);
    const nextCompleted = (s.completedDepIds ?? []).filter(isDepVisible);
    const nextTitles: Record<string, string> = {};
    if (s.dependencyTitles) {
      for (const [depId, title] of Object.entries(s.dependencyTitles)) {
        if (isDepVisible(depId)) nextTitles[depId] = title;
      }
    }
    const hiddenCount = Math.max(0, origDeps.length - nextDependsOn.length);

    const nextScheduling: GlobalTaskSchedulingSummary = {
      ...(s.manual !== undefined ? { manual: s.manual } : {}),
      ...(nextDependsOn.length > 0 ? { dependsOn: nextDependsOn } : {}),
      ...(Object.keys(nextTitles).length > 0 ? { dependencyTitles: nextTitles } : {}),
      ...(nextCompleted.length > 0 ? { completedDepIds: nextCompleted } : {}),
      ...(hiddenCount > 0 ? { hiddenDependencyCount: hiddenCount } : {}),
      ...(s.note ? { note: s.note } : {}),
    };

    const hasRemaining = Boolean(
      nextScheduling.manual
      || nextScheduling.dependsOn?.length
      || nextScheduling.hiddenDependencyCount
      || nextScheduling.note,
    );
    if (!hasRemaining) {
      const { scheduling: _omitted, ...rest } = task;
      return rest;
    }
    return { ...task, scheduling: nextScheduling };
  });
}

export type GlobalTaskLiveBrainStateLookup = (serverId: string, sessionName: string) => string | undefined;

function getGlobalTaskLiveBrainStateLookup(): GlobalTaskLiveBrainStateLookup | null {
  // Use Symbol.for inline inside hoisted functions to avoid ESM circular-import TDZ
  // when WsBridge static initialization registers the lookup before this module body finishes evaluating.
  const fn = (globalThis as Record<PropertyKey, unknown>)[Symbol.for('imcodes.globalTaskLiveBrainStateLookup')];
  return typeof fn === 'function' ? (fn as GlobalTaskLiveBrainStateLookup) : null;
}

export function configureGlobalTaskLiveBrainStateLookup(lookup: GlobalTaskLiveBrainStateLookup | null): void {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for('imcodes.globalTaskLiveBrainStateLookup')] = lookup;
}

export async function getGlobalTaskSummaryForServerTask(
  db: Database,
  serverId: string,
  taskId: string,
): Promise<GlobalTaskSummaryRow | null> {
  const row = await db.queryOne<RawSummaryRow>(
    'SELECT * FROM global_task_pair_summaries WHERE server_id = $1 AND task_id = $2',
    [serverId, taskId],
  );
  if (!row) return null;

  const serverMeta = await getServerMetaForGlobalTask(db, serverId);
  if (!serverMeta) return null;

  let brainLabelFallback: string | undefined;
  let brainProjectFallback: string | undefined;
  if (row.brain_session) {
    const sess = await db.queryOne<{ label: string | null; project_name: string | null }>(
      'SELECT label, project_name FROM sessions WHERE server_id = $1 AND name = $2',
      [serverId, row.brain_session],
    );
    if (sess) {
      brainLabelFallback = cleanOptionalStr(sess.label);
      brainProjectFallback = cleanOptionalStr(sess.project_name);
    }
  }

  const mapped = mapRawSummaryRow(row, serverMeta, brainLabelFallback, brainProjectFallback);
  await enrichSchedulingCompletedDeps(db, [mapped]);
  return mapped;
}

export async function listGlobalTaskSnapshotWithAccessForUser(
  db: Database,
  userId: string,
  mutedServerIds?: readonly string[],
  mutedProjectKeys?: readonly string[],
): Promise<{ snapshot: GlobalTaskSnapshotResponse; accesses: ResolvedGlobalTaskServerAccess[]; earliestExpiresAt: number | null }> {
  const ts = Date.now();
  const { accesses, earliestExpiresAt } = await resolveGlobalTaskAccessDetailsForUser(db, userId, ts);
  const servers: GlobalTaskServerSummary[] = accesses.map((access) => {
    const meta = buildMetaAccessFields(access);
    const allowedSessions = access.scope === 'sessions' && access.allowedBrainSessions
      ? [...access.allowedBrainSessions].sort()
      : undefined;
    const sessionRoles = access.sessionRoles && access.sessionRoles.size > 0
      ? Object.fromEntries([...access.sessionRoles.entries()].sort(([a], [b]) => a.localeCompare(b)))
      : undefined;
    const directSharedBrainSessions = access.directSharedBrainSessions && access.directSharedBrainSessions.size > 0
      ? [...access.directSharedBrainSessions].sort()
      : undefined;
    const hasOrgOversight = Boolean(access.hasOversightFull || (access.oversightBrainSessions && access.oversightBrainSessions.size > 0));
    return {
      id: access.server.id,
      name: access.server.name || access.server.id,
      online: access.server.status === 'online',
      ...(meta.accessScope || meta.shareRole || access.scope === 'sessions' ? { scope: access.scope } : {}),
      ...(access.hasDirectShare ? { hasDirectShare: true } : {}),
      ...(access.hasDirectServerShare ? { hasDirectServerShare: true } : {}),
      ...(directSharedBrainSessions ? { directSharedBrainSessions } : {}),
      ...(hasOrgOversight ? { hasOrgOversight: true } : {}),
      ...(allowedSessions ? { allowedBrainSessions: allowedSessions } : {}),
      ...(sessionRoles ? { sessionRoles } : {}),
      ...meta,
    };
  });
  const accessByServerId = new Map(accesses.map((a) => [a.server.id, a]));
  const serverMetaById = new Map(servers.map((s) => [s.id, { name: s.name, online: s.online }]));

  const mutedSet = new Set((mutedServerIds ?? []).map((id) => cleanStr(id)).filter(Boolean));
  const mutedSessionsByServer = parseMutedSessionsByServer(mutedProjectKeys);
  const activeAccesses = accesses.filter((a) => !mutedSet.has(a.server.id));
  const activeServerIds = activeAccesses.map((a) => a.server.id);

  if (activeServerIds.length === 0) {
    return {
      snapshot: { tasks: [], brains: [], servers, stats: emptyGlobalTaskCompletionStats(), ts },
      accesses,
      earliestExpiresAt,
    };
  }

  const serverPlaceholders = activeServerIds.map((_, idx) => `$${idx + 1}`).join(', ');
  const sessionRows = await db.query<Pick<DbSession, 'server_id' | 'name' | 'project_name' | 'label' | 'state' | 'agent_type' | 'role'>>(
    `SELECT server_id, name, project_name, label, state, agent_type, role
       FROM sessions
      WHERE server_id IN (${serverPlaceholders})
      ORDER BY created_at ASC`,
    activeServerIds,
  );

  const liveSessionLabelByKey = new Map<string, string>();
  const liveSessionProjectByKey = new Map<string, string>();
  const brains: GlobalTaskBrainSummary[] = [];
  for (const sess of sessionRows) {
    if (!sess.name || isSubSessionName(sess.name) || isWorkerSessionName(sess.name)) continue;
    if (sess.role && sess.role !== 'brain') continue;
    const access = accessByServerId.get(sess.server_id);
    if (!access || !isRowAllowedByAccess(access, sess.name)) continue;
    const meta = serverMetaById.get(sess.server_id);
    if (!meta) continue;
    const key = `${sess.server_id}\u0000${sess.name}`;
    const explicitLabel = cleanOptionalStr(sess.label);
    const projectFallback = cleanOptionalStr(sess.project_name);
    if (explicitLabel) liveSessionLabelByKey.set(key, explicitLabel);
    if (projectFallback) liveSessionProjectByKey.set(key, projectFallback);
    const label = pickReadableSessionDisplay([explicitLabel, projectFallback], sess.name)
      ?? fallbackReadableSessionDisplay(sess.name, { defaultLabel: 'Brain', workerLabel: 'Worker' });
    const liveBrainStateLookup = getGlobalTaskLiveBrainStateLookup();
    const liveState = meta.online && liveBrainStateLookup
      ? liveBrainStateLookup(sess.server_id, sess.name)
      : undefined;
    brains.push({
      serverId: sess.server_id,
      serverName: meta.name,
      serverOnline: meta.online,
      sessionName: sess.name,
      projectName: sess.project_name || '',
      label,
      state: liveState || sess.state || 'unknown',
      agentType: sess.agent_type || '',
      ...buildMetaAccessFields(access, sess.name),
    });
  }

  const { whereSql, params: scopedParams, hasAnyScope } = buildScopedSummaryPredicate(activeAccesses, mutedSessionsByServer);
  if (!hasAnyScope) {
    return {
      snapshot: { tasks: [], brains, servers, stats: emptyGlobalTaskCompletionStats(), ts },
      accesses,
      earliestExpiresAt,
    };
  }

  const activeTaskRows = (await db.query<RawSummaryRow>(
    `SELECT * FROM global_task_pair_summaries
      WHERE ${whereSql}
        AND is_terminal = FALSE
      ORDER BY updated_at DESC`,
    scopedParams,
  )).filter((row) => isRowVisibleWithProjectMute(accessByServerId.get(row.server_id), row.brain_session, mutedSessionsByServer, row.server_id));

  const recentTerminalRows = (await db.query<RawSummaryRow>(
    `SELECT * FROM global_task_pair_summaries
      WHERE ${whereSql}
        AND is_terminal = TRUE
        AND updated_at >= $${scopedParams.length + 1}
      ORDER BY updated_at DESC
      LIMIT $${scopedParams.length + 2}`,
    [...scopedParams, ts - GLOBAL_TASK_TERMINAL_WINDOW_MS, GLOBAL_TASK_RECENT_FINISHED_LIMIT],
  )).filter((row) => isRowVisibleWithProjectMute(accessByServerId.get(row.server_id), row.brain_session, mutedSessionsByServer, row.server_id));

  const statsRows = (await db.query<Pick<RawSummaryRow, 'server_id' | 'brain_session' | 'status' | 'started_at' | 'ended_at' | 'created_at' | 'updated_at'>>(
    `SELECT server_id, brain_session, status, started_at, ended_at, created_at, updated_at
       FROM global_task_pair_summaries
      WHERE ${whereSql}
        AND status = 'done'
        AND updated_at >= $${scopedParams.length + 1}`,
    [...scopedParams, ts - GLOBAL_TASK_STATS_MAX_WINDOW_MS],
  )).filter((row) => !row.server_id || isRowVisibleWithProjectMute(accessByServerId.get(row.server_id), row.brain_session, mutedSessionsByServer, row.server_id));
  const stats = computeGlobalTaskCompletionStats(
    statsRows.map((row) => ({
      status: String(row.status || ''),
      startedAt: Number(row.started_at ?? 0) || 0,
      endedAt: Number(row.ended_at ?? 0) || 0,
      createdAt: Number(row.created_at ?? 0) || 0,
      updatedAt: Number(row.updated_at ?? 0) || 0,
    })),
    ts,
  );

  const tasks: GlobalTaskSummaryRow[] = [];
  const knownStatusByKey = new Map<string, string>();
  const depBrainSessionByKey = new Map<string, string>();
  for (const row of [...activeTaskRows, ...recentTerminalRows]) {
    const access = accessByServerId.get(row.server_id);
    const meta = serverMetaById.get(row.server_id);
    if (!access || !meta || !isRowVisibleWithProjectMute(access, row.brain_session, mutedSessionsByServer, row.server_id)) continue;
    const key = `${row.server_id}\u0000${row.task_id}`;
    knownStatusByKey.set(key, String(row.status || ''));
    if (row.brain_session) depBrainSessionByKey.set(key, String(row.brain_session));
    const brainKeyStr = row.brain_session ? `${row.server_id}\u0000${row.brain_session}` : '';
    const brainFallback = brainKeyStr ? liveSessionLabelByKey.get(brainKeyStr) : undefined;
    const projectFallback = brainKeyStr ? liveSessionProjectByKey.get(brainKeyStr) : undefined;
    const mapped = mapRawSummaryRow(row, meta, brainFallback, projectFallback);
    tasks.push({
      ...mapped,
      ...buildMetaAccessFields(access, row.brain_session),
    });
  }

  await enrichSchedulingCompletedDeps(db, tasks, knownStatusByKey, accessByServerId, depBrainSessionByKey);
  const projectedTasks = await projectTasksSchedulingForAccess(db, tasks, accessByServerId, depBrainSessionByKey);

  return { snapshot: { tasks: projectedTasks, brains, servers, stats, ts }, accesses, earliestExpiresAt };
}

export async function listGlobalTaskSnapshotForUser(
  db: Database,
  userId: string,
  mutedServerIds?: readonly string[],
  mutedProjectKeys?: readonly string[],
): Promise<GlobalTaskSnapshotResponse> {
  const { snapshot } = await listGlobalTaskSnapshotWithAccessForUser(db, userId, mutedServerIds, mutedProjectKeys);
  return snapshot;
}
