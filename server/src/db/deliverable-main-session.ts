import type { DeliverableRecord } from '../../../shared/deliverables.js';
import { isSubSessionName } from '../../../shared/session-scope.js';
import { rawSubSessionIdFromDisplayName } from '../../../shared/tab-sharing.js';
import { resolveServerMembershipRole } from '../security/authorization.js';
import type { Database } from './client.js';
import { resolveEffectiveShareCoverage } from './tab-sharing.js';

const MAX_SUB_SESSION_HOPS = 8;
const BARE_SUB_SESSION_ID_RE = /^[a-z0-9]{8}$/i;

export interface DeliverableMainSessionViewer {
  userId: string;
  restrictServerId?: string;
  restrictSessionName?: string;
  now?: number;
}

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

interface SessionShareRow {
  server_id: string;
  session_name: string;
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

/**
 * Extract the canonical raw sub-session ID from either a `deck_sub_<id>` display name
 * or a bare 8-character sub-session ID accepted by sub-session APIs and share coverage.
 */
function extractSubSessionId(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  const fromPrefixed = rawSubSessionIdFromDisplayName(trimmed);
  if (fromPrefixed) return fromPrefixed;
  if (BARE_SUB_SESSION_ID_RE.test(trimmed)) return trimmed;
  return null;
}

function isActiveSessionState(state: string | null | undefined): boolean {
  return state === 'running' || state === 'idle';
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
  const curActive = isActiveSessionState(current.state) ? 0 : 1;
  const candActive = isActiveSessionState(candidate.state) ? 0 : 1;
  if (candActive !== curActive) return candActive < curActive ? candidate : current;
  const curUpdated = Number(current.updated_at ?? 0);
  const candUpdated = Number(candidate.updated_at ?? 0);
  return candUpdated > curUpdated ? candidate : current;
}

/**
 * Resolve which `(serverId, mainSessionName)` tuples the caller is actually allowed
 * to see. Server owners/members and whole-server share holders see all main sessions
 * on that server; sub-session-only share holders MUST NOT receive unauthorized parent
 * main-session names or labels.
 */
async function resolveAuthorizedMainSessionKeys(
  db: Database,
  viewer: DeliverableMainSessionViewer,
  candidatePairs: ReadonlyArray<{ serverId: string; sessionName: string }>,
): Promise<Set<string>> {
  const allowed = new Set<string>();
  if (candidatePairs.length === 0) return allowed;

  const now = viewer.now ?? Date.now();
  const filtered: Array<{ serverId: string; sessionName: string; key: string }> = [];
  const candidateServers = new Set<string>();
  const seenKeys = new Set<string>();

  for (const pair of candidatePairs) {
    if (viewer.restrictServerId && pair.serverId !== viewer.restrictServerId) continue;
    if (viewer.restrictSessionName && pair.sessionName !== viewer.restrictSessionName) continue;
    const key = serverScopedKey(pair.serverId, pair.sessionName);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    filtered.push({ ...pair, key });
    candidateServers.add(pair.serverId);
  }

  if (filtered.length === 0) return allowed;

  const serverWideAllowed = new Set<string>();
  const serverWideDenied = new Set<string>();

  for (const serverId of candidateServers) {
    const membership = await resolveServerMembershipRole(db, serverId, viewer.userId);
    if (membership !== 'none') {
      serverWideAllowed.add(serverId);
      continue;
    }
    const serverCoverage = await resolveEffectiveShareCoverage(db, {
      userId: viewer.userId,
      target: { kind: 'server', serverId },
      now,
    });
    if (serverCoverage) {
      serverWideAllowed.add(serverId);
    } else {
      serverWideDenied.add(serverId);
    }
  }

  const sessionCheckServerIds = new Set<string>();
  const sessionCheckNames = new Set<string>();
  const sessionCheckPairs: Array<{ serverId: string; sessionName: string; key: string }> = [];

  for (const item of filtered) {
    if (serverWideAllowed.has(item.serverId)) {
      allowed.add(item.key);
    } else if (serverWideDenied.has(item.serverId)) {
      sessionCheckServerIds.add(item.serverId);
      sessionCheckNames.add(item.sessionName);
      sessionCheckPairs.push(item);
    }
  }

  if (sessionCheckPairs.length > 0) {
    const rows = await db.query<SessionShareRow>(`
      SELECT server_id, session_name
      FROM session_shares
      WHERE revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > $1)
        AND target_user_id = $2
        AND server_id = ANY($3::text[])
        AND session_name = ANY($4::text[])
    `, [now, viewer.userId, [...sessionCheckServerIds], [...sessionCheckNames]]);
    const grantedKeys = new Set<string>();
    for (const row of rows) {
      if (row.server_id && row.session_name) {
        grantedKeys.add(serverScopedKey(row.server_id, row.session_name));
      }
    }
    for (const item of sessionCheckPairs) {
      if (grantedKeys.has(item.key)) {
        allowed.add(item.key);
      }
    }
  }

  return allowed;
}

/**
 * Enrich deliverables with canonical owning main-session attribution (`mainSessionName`,
 * `mainSessionLabel`) using batched, server-scoped SQL queries (zero N+1 queries, no DB migration)
 * and caller-scoped authorization filtering.
 *
 * Resolution order per deliverable (strictly scoped to `record.serverId`):
 * 1. Main session name directly -> look up `sessions(server_id, name)` for label.
 * 2. Sub-session (`deck_sub_<id>` or bare 8-char ID) -> follow `sub_sessions.parent_session`
 *    chain (bounded hops, cycle-safe over normalized IDs) to its owning main session, then look
 *    up `sessions(server_id, name)`.
 * 3. Deleted/unparented sub-session or null `sessionName` -> fall back to `sessions` on the same
 *    `server_id` matching `project_dir` (preferring `role = 'brain'`, active `running`/`idle`,
 *    most recently updated), then matching `project_name`.
 * 4. Authorization filter: strip `mainSessionName` and `mainSessionLabel` for any candidate main
 *    session the caller is not authorized to access (e.g. sub-session-only share grants).
 */
export async function enrichDeliverablesMainSession(
  db: Database,
  records: DeliverableRecord[],
  viewer: DeliverableMainSessionViewer,
): Promise<DeliverableRecord[]> {
  if (records.length === 0) return records;

  const uniqueServerIds = new Set<string>();
  const resolvedNameByIndex = new Array<string | null>(records.length).fill(null);

  // Track sub-session chain hops per record index using normalized raw sub-session IDs.
  const pendingSubByIndex = new Map<number, { serverId: string; currentSubId: string; seen: Set<string> }>();

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const serverId = rec.serverId?.trim() ?? '';
    if (!serverId) continue;
    uniqueServerIds.add(serverId);
    const sessionName = rec.sessionName?.trim() ?? '';
    if (!sessionName) continue;
    const subId = extractSubSessionId(sessionName);
    if (subId) {
      pendingSubByIndex.set(i, {
        serverId,
        currentSubId: subId,
        seen: new Set([`sub:${subId}`]),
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
      subIds.add(entry.currentSubId);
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
      const parent = parentByKey.get(serverScopedKey(entry.serverId, entry.currentSubId)) ?? null;
      if (!parent) {
        pendingSubByIndex.delete(idx);
        continue;
      }
      const parentSubId = extractSubSessionId(parent);
      if (parentSubId) {
        const canonicalKey = `sub:${parentSubId}`;
        if (entry.seen.has(canonicalKey)) {
          pendingSubByIndex.delete(idx);
          continue;
        }
        entry.seen.add(canonicalKey);
        entry.currentSubId = parentSubId;
      } else {
        if (entry.seen.has(`main:${parent}`)) {
          pendingSubByIndex.delete(idx);
          continue;
        }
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
        CASE WHEN state IN ('running', 'idle') THEN 0 ELSE 1 END ASC,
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

  // Step 4: Determine candidate main sessions per record, then batch-authorize before exposing.
  const candidates = records.map((rec, i) => {
    const serverId = rec.serverId?.trim() ?? '';
    if (!serverId) return null;
    const exactName = resolvedNameByIndex[i];
    if (exactName) {
      const row = sessionByNameKey.get(serverScopedKey(serverId, exactName));
      return {
        serverId,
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
        serverId,
        mainSessionName: matched.name,
        mainSessionLabel: pickSessionLabel(matched, rec.projectName),
      };
    }
    return null;
  });

  const authPairs: Array<{ serverId: string; sessionName: string }> = [];
  for (const cand of candidates) {
    if (cand) {
      authPairs.push({ serverId: cand.serverId, sessionName: cand.mainSessionName });
    }
  }
  const authorizedKeys = await resolveAuthorizedMainSessionKeys(db, viewer, authPairs);

  return records.map((rec, i) => {
    const cand = candidates[i];
    if (!cand) return rec;
    if (!authorizedKeys.has(serverScopedKey(cand.serverId, cand.mainSessionName))) {
      // Caller lacks authorization for the resolved main session: preserve original record fields only.
      return rec;
    }
    return {
      ...rec,
      mainSessionName: cand.mainSessionName,
      mainSessionLabel: cand.mainSessionLabel,
    };
  });
}
