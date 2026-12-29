import type { DeliverableRecord } from '../../../shared/deliverables.js';
import { isSubSessionName } from '../../../shared/session-scope.js';
import { rawSubSessionIdFromDisplayName } from '../../../shared/tab-sharing.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import {
  getLoadedEnterpriseServerPlugin,
} from '../enterprise-host.js';
import type { EnterpriseServerShareAuthContext } from '../enterprise-contract.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamIds,
} from '../security/effective-team-membership.js';
import type { Database } from './client.js';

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

interface ServerAccessRow {
  id: string;
  user_id: string | null;
  owner_status: string | null;
  actor_status: string | null;
}

interface ServerShareIdRow {
  server_id: string;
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
 * Resolve which `(serverId, mainSessionName)` tuples the caller is currently authorized
 * to access using constant-query batched lookups (zero per-server / per-record N+1):
 * 1. Enforce `participant_daemon` restrictions (`restrictServerId`, `restrictSessionName`).
 * 2. One batched query for all candidate servers' ownership + active owner/actor status.
 *    Disabled owners or actors deny ALL membership and share paths immediately.
 * 3. One batched query for team/group membership on remaining active non-owned servers.
 * 4. One batched `server_shares` query + one batched `session_shares` query scoped strictly
 *    by `(server_id, session_name)` and verified against `existingSessionKeys`.
 * 5. Apply share policy plugin hook (when active) ONLY to servers with actual matching
 *    share grants, preferring the batched `authorizeServerSharesInTx` hook (one call for
 *    all candidate servers) with fail-closed fallback to single-server `authorizeServerShareInTx`.
 */
async function resolveAuthorizedMainSessionKeys(
  db: Database,
  viewer: DeliverableMainSessionViewer,
  candidatePairs: ReadonlyArray<{ serverId: string; sessionName: string }>,
  existingSessionKeys: ReadonlySet<string>,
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

  // Query 1 (batched): server existence, owner, owner status, actor status.
  const serverRows = await db.query<ServerAccessRow>(`
    SELECT s.id,
           s.user_id,
           o.status AS owner_status,
           (SELECT a.status FROM users a WHERE a.id = $2) AS actor_status
    FROM servers s
    LEFT JOIN users o ON o.id = s.user_id
    WHERE s.id = ANY($1::text[])
  `, [[...candidateServers], viewer.userId]);

  const serverWideAllowed = new Set<string>();
  const activeNonOwnedOwners = new Map<string, string>(); // serverId -> ownerUserId

  for (const row of serverRows) {
    if (!row.id || !row.user_id) continue;
    if (!isUserStatusActive(row.owner_status) || !isUserStatusActive(row.actor_status)) continue;
    if (row.user_id === viewer.userId) {
      serverWideAllowed.add(row.id);
    } else {
      activeNonOwnedOwners.set(row.id, row.user_id);
    }
  }

  // Query 2 (batched): team/group membership on remaining active non-owned servers.
  const nonOwnedServerIds = [...activeNonOwnedOwners.keys()];
  if (nonOwnedServerIds.length > 0) {
    if (isEffectiveTeamMembershipPluginActive()) {
      const { membershipByTeamId } = await resolveEffectiveTeamIds(db, viewer.userId);
      if (membershipByTeamId.size > 0) {
        const groupRows = await db.query<{ server_id: string; team_id: string }>(`
          SELECT server_id, team_id
          FROM machine_groups
          WHERE server_id = ANY($1::text[])
        `, [nonOwnedServerIds]);
        for (const row of groupRows) {
          if (row.server_id && row.team_id && membershipByTeamId.has(row.team_id)) {
            serverWideAllowed.add(row.server_id);
          }
        }
      }
    } else {
      const memberRows = await db.query<{ server_id: string }>(`
        SELECT DISTINCT mg.server_id
        FROM machine_groups mg
        JOIN team_members tm ON tm.team_id = mg.team_id
        WHERE mg.server_id = ANY($1::text[])
          AND tm.user_id = $2
      `, [nonOwnedServerIds, viewer.userId]);
      for (const row of memberRows) {
        if (row.server_id) serverWideAllowed.add(row.server_id);
      }
    }
  }

  // Query 3 (batched): whole-server share grants on remaining active non-member servers.
  const shareCheckServerIds = nonOwnedServerIds.filter((sid) => !serverWideAllowed.has(sid));
  const grantedServerShareIds = new Set<string>();
  if (shareCheckServerIds.length > 0) {
    const serverShareRows = await db.query<ServerShareIdRow>(`
      SELECT DISTINCT server_id
      FROM server_shares
      WHERE revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > $1)
        AND target_user_id = $2
        AND server_id = ANY($3::text[])
    `, [now, viewer.userId, shareCheckServerIds]);
    for (const row of serverShareRows) {
      if (row.server_id) grantedServerShareIds.add(row.server_id);
    }
  }

  // Collect direct session_shares candidates (only active, non-server-wide, no server share, existing sessions).
  const shareCheckServerSet = new Set(shareCheckServerIds);
  const sessionCheckServerIds = new Set<string>();
  const sessionCheckNames = new Set<string>();
  const sessionCheckPairs: Array<{ serverId: string; sessionName: string; key: string }> = [];

  for (const item of filtered) {
    if (serverWideAllowed.has(item.serverId)) {
      allowed.add(item.key);
      continue;
    }
    if (!shareCheckServerSet.has(item.serverId)) continue;
    if (grantedServerShareIds.has(item.serverId)) continue;
    if (!existingSessionKeys.has(item.key)) continue;
    sessionCheckServerIds.add(item.serverId);
    sessionCheckNames.add(item.sessionName);
    sessionCheckPairs.push(item);
  }

  // Query 4 (batched): direct session_shares strictly matched on (server_id, session_name).
  const grantedSessionShareKeys = new Set<string>();
  const grantedSessionShareServerIds = new Set<string>();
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
    const matchedKeys = new Set<string>();
    for (const row of rows) {
      if (row.server_id && row.session_name) {
        matchedKeys.add(serverScopedKey(row.server_id, row.session_name));
      }
    }
    for (const item of sessionCheckPairs) {
      if (matchedKeys.has(item.key)) {
        grantedSessionShareKeys.add(item.key);
        grantedSessionShareServerIds.add(item.serverId);
      }
    }
  }

  // Apply share policy hook ONLY to servers that matched an effective server or session share.
  const policyCandidateServerIds = new Set<string>([
    ...grantedServerShareIds,
    ...grantedSessionShareServerIds,
  ]);
  const policyAllowedServerIds = new Set<string>();
  if (policyCandidateServerIds.size > 0) {
    const contexts: EnterpriseServerShareAuthContext[] = [];
    for (const serverId of policyCandidateServerIds) {
      const ownerUserId = activeNonOwnedOwners.get(serverId);
      if (!ownerUserId) continue;
      contexts.push({
        kind: 'tab_share',
        stage: 'redeem',
        actorUserId: viewer.userId,
        serverId,
        serverOwnerUserId: ownerUserId,
        targetUserId: viewer.userId,
        shareMode: 'user',
      });
    }

    const plugin = getLoadedEnterpriseServerPlugin();
    if (plugin?.authorizeServerSharesInTx) {
      const decisions = await plugin.authorizeServerSharesInTx(db, contexts);
      for (const ctx of contexts) {
        if (ctx.serverId && decisions.get(ctx.serverId)?.allowed === true) {
          policyAllowedServerIds.add(ctx.serverId);
        }
      }
    } else if (plugin?.authorizeServerShareInTx) {
      for (const ctx of contexts) {
        if (!ctx.serverId) continue;
        const decision = await plugin.authorizeServerShareInTx(db, ctx);
        if (decision.allowed) {
          policyAllowedServerIds.add(ctx.serverId);
        }
      }
    } else {
      for (const ctx of contexts) {
        if (ctx.serverId) policyAllowedServerIds.add(ctx.serverId);
      }
    }
  }

  for (const item of filtered) {
    if (allowed.has(item.key)) continue;
    if (!policyAllowedServerIds.has(item.serverId)) continue;
    if (grantedServerShareIds.has(item.serverId) || grantedSessionShareKeys.has(item.key)) {
      allowed.add(item.key);
    }
  }

  return allowed;
}

/**
 * Enrich deliverables with canonical owning main-session attribution (`mainSessionName`,
 * `mainSessionLabel`) using batched, server-scoped SQL queries (constant query count regardless
 * of deliverable/server count, zero DB migration) and caller-scoped authorization filtering.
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
  const existingSessionKeys = new Set<string>();
  if (exactNames.size > 0) {
    const exactRows = await db.query<SessionLookupRow>(`
      SELECT server_id, name, project_name, project_dir, label, role, state, updated_at
      FROM sessions
      WHERE server_id = ANY($1::text[])
        AND name = ANY($2::text[])
    `, [[...exactServerIds], [...exactNames]]);
    for (const row of exactRows) {
      if (!row.server_id || !row.name) continue;
      const key = serverScopedKey(row.server_id, row.name);
      sessionByNameKey.set(key, row);
      existingSessionKeys.add(key);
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
      existingSessionKeys.add(serverScopedKey(row.server_id, row.name));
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
  const authorizedKeys = await resolveAuthorizedMainSessionKeys(db, viewer, authPairs, existingSessionKeys);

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
