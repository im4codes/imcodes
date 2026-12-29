import type { DeliverableRecord } from '../../../shared/deliverables.js';
import { isSubSessionName } from '../../../shared/session-scope.js';
import type { Database } from './client.js';

const SUB_SESSION_PREFIX = 'deck_sub_';
const MAX_SUB_SESSION_HOPS = 8;

interface SubSessionParentRow {
  id: string;
  server_id: string;
  parent_session: string | null;
}

interface SessionLookupRow {
  server_id: string;
  name: string;
  project_name: string | null;
  project_dir: string | null;
  label: string | null;
  role: string | null;
  state: string | null;
  updated_at: number | string;
}

function serverScopedKey(serverId: string, value: string): string {
  return `${serverId}\u0000${value}`;
}

function normalizeProjectDir(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped || trimmed;
}

function pickSessionLabel(row: SessionLookupRow | undefined, fallbackProjectName: string | null): string | null {
  const fromLabel = row?.label?.trim();
  if (fromLabel) return fromLabel;
  const fromProject = row?.project_name?.trim();
  if (fromProject) return fromProject;
  const fromFallback = fallbackProjectName?.trim();
  return fromFallback || null;
}

function chooseBetterFallback(
  current: SessionLookupRow | undefined,
  candidate: SessionLookupRow,
): SessionLookupRow {
  if (!current) return candidate;
  const curBrain = current.role === 'brain' ? 0 : 1;
  const candBrain = candidate.role === 'brain' ? 0 : 1;
  if (candBrain !== curBrain) return candBrain < curBrain ? candidate : current;
  const curRunning = current.state === 'running' ? 0 : 1;
  const candRunning = candidate.state === 'running' ? 0 : 1;
  if (candRunning !== curRunning) return candRunning < curRunning ? candidate : current;
  const curUpdated = Number(current.updated_at ?? 0);
  const candUpdated = Number(candidate.updated_at ?? 0);
  return candUpdated > curUpdated ? candidate : current;
}

/**
 * Enrich deliverables with canonical owning main-session attribution (`mainSessionName`,
 * `mainSessionLabel`) using batched, server-scoped SQL queries (zero N+1 queries, no DB migration).
 *
 * Resolution order per deliverable (strictly scoped to `record.serverId`):
 * 1. Main session name directly -> look up `sessions(server_id, name)` for label.
 * 2. Sub-session (`deck_sub_<id>`) -> follow `sub_sessions.parent_session` chain (bounded hops,
 *    cycle-safe) to its owning main session, then look up `sessions(server_id, name)`.
 * 3. Deleted/unparented sub-session or null `sessionName` -> fall back to `sessions` on the same
 *    `server_id` matching `project_dir` (preferring `role = 'brain'`, running, most recently updated),
 *    then matching `project_name`.
 */
export async function enrichDeliverablesMainSession(
  db: Database,
  records: DeliverableRecord[],
): Promise<DeliverableRecord[]> {
  if (records.length === 0) return records;

  const uniqueServerIds = new Set<string>();
  const resolvedNameByIndex = new Array<string | null>(records.length).fill(null);

  // Track sub-session chain hops per record index: Map<recordIndex, currentSessionName>
  const pendingSubByIndex = new Map<number, { serverId: string; current: string; seen: Set<string> }>();

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const serverId = rec.serverId?.trim() ?? '';
    if (!serverId) continue;
    uniqueServerIds.add(serverId);
    const sessionName = rec.sessionName?.trim() ?? '';
    if (!sessionName) continue;
    if (isSubSessionName(sessionName)) {
      pendingSubByIndex.set(i, {
        serverId,
        current: sessionName,
        seen: new Set([sessionName]),
      });
    } else {
      resolvedNameByIndex[i] = sessionName;
    }
  }

  if (uniqueServerIds.size === 0) {
    return records;
  }

  // Step 1: Batched hop-by-hop resolution for sub_sessions -> parent_session chains.
  for (let hop = 0; hop < MAX_SUB_SESSION_HOPS && pendingSubByIndex.size > 0; hop += 1) {
    const subServerIds = new Set<string>();
    const subIds = new Set<string>();
    for (const entry of pendingSubByIndex.values()) {
      subServerIds.add(entry.serverId);
      const subId = entry.current.slice(SUB_SESSION_PREFIX.length).trim();
      if (subId) subIds.add(subId);
    }
    if (subIds.size === 0) break;

    const parentRows = await db.query<SubSessionParentRow>(`
      SELECT id, server_id, parent_session
      FROM sub_sessions
      WHERE server_id = ANY($1::text[])
        AND id = ANY($2::text[])
    `, [[...subServerIds], [...subIds]]);

    const parentByKey = new Map<string, string | null>();
    for (const row of parentRows) {
      if (!row.server_id || !row.id) continue;
      const parent = row.parent_session?.trim() || null;
      parentByKey.set(serverScopedKey(row.server_id, row.id), parent);
    }

    for (const [idx, entry] of [...pendingSubByIndex.entries()]) {
      const subId = entry.current.slice(SUB_SESSION_PREFIX.length).trim();
      const parent = subId ? (parentByKey.get(serverScopedKey(entry.serverId, subId)) ?? null) : null;
      if (!parent || entry.seen.has(parent)) {
        pendingSubByIndex.delete(idx);
        continue;
      }
      if (isSubSessionName(parent)) {
        entry.seen.add(parent);
        entry.current = parent;
      } else {
        resolvedNameByIndex[idx] = parent;
        pendingSubByIndex.delete(idx);
      }
    }
  }

  // Step 2: Batched lookup for exact resolved session names.
  const exactServerIds = new Set<string>();
  const exactNames = new Set<string>();
  const fallbackServerIds = new Set<string>();
  const fallbackDirs = new Set<string>();
  const fallbackProjects = new Set<string>();

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const serverId = rec.serverId?.trim() ?? '';
    if (!serverId) continue;
    const resolvedName = resolvedNameByIndex[i];
    if (resolvedName) {
      exactServerIds.add(serverId);
      exactNames.add(resolvedName);
      continue;
    }
    const dir = rec.projectDir?.trim() ?? '';
    const normDir = normalizeProjectDir(dir);
    const proj = rec.projectName?.trim() ?? '';
    if (dir || proj) {
      fallbackServerIds.add(serverId);
      if (dir) fallbackDirs.add(dir);
      if (normDir && normDir !== dir) fallbackDirs.add(normDir);
      if (dir && !dir.endsWith('/')) fallbackDirs.add(`${dir}/`);
      if (proj) fallbackProjects.add(proj);
    }
  }

  const sessionByNameKey = new Map<string, SessionLookupRow>();
  if (exactNames.size > 0) {
    const exactRows = await db.query<SessionLookupRow>(`
      SELECT server_id, name, project_name, project_dir, label, role, state, updated_at
      FROM sessions
      WHERE server_id = ANY($1::text[])
        AND name = ANY($2::text[])
    `, [[...exactServerIds], [...exactNames]]);
    for (const row of exactRows) {
      if (!row.server_id || !row.name) continue;
      sessionByNameKey.set(serverScopedKey(row.server_id, row.name), row);
    }
  }

  // Step 3: Batched fallback lookup by (server_id, project_dir) or (server_id, project_name).
  const bestByDirKey = new Map<string, SessionLookupRow>();
  const bestByProjectKey = new Map<string, SessionLookupRow>();
  if (fallbackServerIds.size > 0 && (fallbackDirs.size > 0 || fallbackProjects.size > 0)) {
    const fallbackRows = await db.query<SessionLookupRow>(`
      SELECT server_id, name, project_name, project_dir, label, role, state, updated_at
      FROM sessions
      WHERE server_id = ANY($1::text[])
        AND (
          project_dir = ANY($2::text[])
          OR project_name = ANY($3::text[])
        )
      ORDER BY
        CASE WHEN role = 'brain' THEN 0 ELSE 1 END ASC,
        CASE WHEN state = 'running' THEN 0 ELSE 1 END ASC,
        updated_at DESC
    `, [[...fallbackServerIds], [...fallbackDirs], [...fallbackProjects]]);

    for (const row of fallbackRows) {
      if (!row.server_id || !row.name || isSubSessionName(row.name)) continue;
      const normDir = normalizeProjectDir(row.project_dir);
      if (normDir) {
        const dirKey = serverScopedKey(row.server_id, normDir);
        bestByDirKey.set(dirKey, chooseBetterFallback(bestByDirKey.get(dirKey), row));
      }
      const proj = row.project_name?.trim() ?? '';
      if (proj) {
        const projKey = serverScopedKey(row.server_id, proj);
        bestByProjectKey.set(projKey, chooseBetterFallback(bestByProjectKey.get(projKey), row));
      }
    }
  }

  return records.map((rec, i) => {
    const serverId = rec.serverId?.trim() ?? '';
    if (!serverId) return rec;

    const exactName = resolvedNameByIndex[i];
    if (exactName) {
      const row = sessionByNameKey.get(serverScopedKey(serverId, exactName));
      return {
        ...rec,
        mainSessionName: exactName,
        mainSessionLabel: pickSessionLabel(row, rec.projectName),
      };
    }

    const normDir = normalizeProjectDir(rec.projectDir);
    const byDir = normDir ? bestByDirKey.get(serverScopedKey(serverId, normDir)) : undefined;
    const proj = rec.projectName?.trim() ?? '';
    const byProj = !byDir && proj ? bestByProjectKey.get(serverScopedKey(serverId, proj)) : undefined;
    const matched = byDir ?? byProj;
    if (matched) {
      return {
        ...rec,
        mainSessionName: matched.name,
        mainSessionLabel: pickSessionLabel(matched, rec.projectName),
      };
    }

    return {
      ...rec,
      mainSessionName: null,
      mainSessionLabel: proj || null,
    };
  });
}
