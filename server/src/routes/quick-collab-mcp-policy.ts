/**
 * Shared authorization & candidate-filtering policy for Quick-Collab MCP routes
 * (`/api/quick-collab/mcp/list` and `/api/quick-collab/mcp/add`).
 *
 * Single source of truth ensuring default MCP candidates expose ONLY:
 *   1) Tier 1: Own local sub-sessions directly parented by `hostSessionKey`
 *      (never sibling sub-sessions under the same root Brain).
 *   2) Tier 2: Same-project `main` sessions matched via `buildCollabCallerProjectKeys`
 *      + `doesSessionMatchProject` (fail-closed when host metadata is missing).
 *
 * Batch-prefetches target main-session project metadata in a single query so
 * candidate filtering scales with O(1) DB round-trips regardless of roster size.
 */
import type { Database } from '../db/client.js';
import {
  buildOrgUnitHeadSubtreeChecker,
  buildServerSessionOrgUnitTarget,
  getOrgUnitTreeSnapshot,
  isOrgUnitHeadSubtreeTarget,
  resolveServerCanonicalProjectKey,
} from '../db/org-units-queries.js';
import { WsBridge } from '../ws/bridge.js';
import {
  buildCollabCallerProjectKeys,
  doesSessionMatchProject,
} from '../../../shared/cross-server-collab.js';
import {
  QUICK_COLLAB_TARGET_KINDS,
  type QuickCollabCandidatesResponse,
  type QuickCollabTargetKind,
} from '../../../shared/quick-collab-agents.js';

export interface OwnSubSessionCheckInput {
  hostServerId: string;
  hostSessionKey: string;
  targetServerId: string;
  targetKind: QuickCollabTargetKind;
  targetParentSession: string | null | undefined;
}

export function isOwnQuickCollabSubSession(input: OwnSubSessionCheckInput): boolean {
  return (
    input.targetServerId === input.hostServerId
    && input.targetKind === QUICK_COLLAB_TARGET_KINDS.SUB
    && Boolean(input.targetParentSession)
    && input.targetParentSession === input.hostSessionKey
  );
}

export interface SessionProjectRow {
  server_id?: string;
  name?: string;
  project_name: string | null;
  project_dir?: string | null;
  canonical_project_key?: string | null;
}

export async function computeHostProjectKeys(
  db: Pick<Database, 'queryOne'>,
  hostServerId: string,
  hostSessionKey: string,
): Promise<string[]> {
  const hostRow = await db.queryOne<SessionProjectRow>(
    `SELECT project_name, project_dir
       FROM sessions
      WHERE server_id = $1 AND name = $2
      LIMIT 1`,
    [hostServerId, hostSessionKey],
  );
  if (!hostRow) return [];
  return buildCollabCallerProjectKeys({
    projectName: hostRow.project_name,
    projectRoot: hostRow.project_dir,
  });
}

/**
 * Authoritative Tier-2 same-project check for `kind === 'main'` targets.
 * Fails closed (`false`) whenever host or target session metadata is missing
 * or yields no normalized project matching keys.
 */
export async function isSameProjectMainSession(
  db: Pick<Database, 'queryOne'>,
  hostServerId: string,
  hostSessionKey: string,
  targetServerId: string,
  targetSessionKey: string,
  precomputedHostKeys?: readonly string[],
): Promise<boolean> {
  const callerKeys = precomputedHostKeys
    ? [...precomputedHostKeys]
    : await computeHostProjectKeys(db, hostServerId, hostSessionKey);
  if (callerKeys.length === 0) return false;

  const targetRow = await db.queryOne<SessionProjectRow>(
    `SELECT project_name, project_dir
       FROM sessions
      WHERE server_id = $1 AND name = $2
      LIMIT 1`,
    [targetServerId, targetSessionKey],
  );
  if (!targetRow) return false;
  return doesSessionMatchProject(
    { projectName: targetRow.project_name, projectDir: targetRow.project_dir },
    callerKeys,
  );
}

export async function isAuthorizedOrgUnitHeadMainTarget(
  db: Pick<Database, 'query' | 'queryOne'>,
  input: {
    userId: string;
    hostServerId: string;
    hostSessionKey: string;
    targetServerId: string;
    targetSessionKey: string;
    targetCanonicalProjectKey?: string | null;
    resolveCanonicalProjectKey?: (serverId: string, sessionName: string) => string | null;
  },
): Promise<boolean> {
  if (!input.userId) return false;
  return isOrgUnitHeadSubtreeTarget(db, {
    userId: input.userId,
    hostServerId: input.hostServerId,
    hostSessionKey: input.hostSessionKey,
    targetServerId: input.targetServerId,
    targetSessionKey: input.targetSessionKey,
    ...(input.targetCanonicalProjectKey !== undefined
      ? { targetCanonicalProjectKey: input.targetCanonicalProjectKey }
      : {}),
    resolveCanonicalProjectKey: input.resolveCanonicalProjectKey ?? WsBridge.getMainCanonicalProjectKey,
  });
}

/**
 * Filter a full `QuickCollabCandidatesResponse` down to the default MCP view
 * using the exact same Tier-1, Tier-2, and org-unit head-subtree rules enforced
 * by `/mcp/add`.
 *
 * Does NOT leak `project_dir` in the returned candidate objects.
 * Uses at most O(1) batched DB queries regardless of how many hosts/sessions exist.
 */
export async function filterDefaultMcpCandidates(
  db: Pick<Database, 'query' | 'queryOne'>,
  input: {
    userId?: string;
    hostServerId: string;
    hostSessionKey: string;
    candidates: QuickCollabCandidatesResponse;
    resolveCanonicalProjectKey?: (serverId: string, sessionName: string) => string | null;
  },
): Promise<QuickCollabCandidatesResponse> {
  const { userId, hostServerId, hostSessionKey, candidates } = input;
  const resolveCanonicalKey = input.resolveCanonicalProjectKey ?? WsBridge.getMainCanonicalProjectKey;

  // Tier 1: only sub-sessions whose direct parentSession is THIS calling window.
  const currentSubs = candidates.currentSubs.filter((cand) => isOwnQuickCollabSubSession({
    hostServerId,
    hostSessionKey,
    targetServerId: cand.serverId,
    targetKind: cand.kind,
    targetParentSession: cand.parentSession,
  }));

  const mainServerIds = new Set<string>();
  const mainSessionNames = new Set<string>();
  for (const cand of candidates.sameServer) {
    if (cand.kind === QUICK_COLLAB_TARGET_KINDS.MAIN) {
      mainServerIds.add(cand.serverId);
      mainSessionNames.add(cand.sessionKey);
    }
  }
  for (const srv of candidates.remoteServers) {
    for (const cand of srv.sessions) {
      if (cand.kind === QUICK_COLLAB_TARGET_KINDS.MAIN) {
        mainServerIds.add(cand.serverId);
        mainSessionNames.add(cand.sessionKey);
      }
    }
  }

  if (mainSessionNames.size === 0) {
    return { currentSubs, sameServer: [], remoteServers: [] };
  }

  const [hostKeys, orgUnitSubtreeChecker] = await Promise.all([
    computeHostProjectKeys(db, hostServerId, hostSessionKey),
    userId
      ? getOrgUnitTreeSnapshot(db, userId)
          .then((snapshot) => buildOrgUnitHeadSubtreeChecker(snapshot, hostServerId, hostSessionKey))
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  if (hostKeys.length === 0 && !orgUnitSubtreeChecker) {
    return { currentSubs, sameServer: [], remoteServers: [] };
  }

  const rows = await db.query<SessionProjectRow>(
    `SELECT server_id, name, project_name, project_dir, canonical_project_key
       FROM sessions
      WHERE server_id = ANY($1::text[])
        AND name = ANY($2::text[])`,
    [[...mainServerIds], [...mainSessionNames]],
  );
  const projectByKey = new Map<string, SessionProjectRow>();
  for (const row of rows) {
    if (row.server_id && row.name) {
      projectByKey.set(`${row.server_id}\0${row.name}`, row);
    }
  }

  const matchesHostProjectOrSubtree = (serverId: string, sessionKey: string): boolean => {
    const row = projectByKey.get(`${serverId}\0${sessionKey}`);
    if (
      hostKeys.length > 0
      && row
      && doesSessionMatchProject(
        { projectName: row.project_name, projectDir: row.project_dir },
        hostKeys,
      )
    ) {
      return true;
    }
    if (orgUnitSubtreeChecker) {
      const { canonicalProjectKey, canonicalKeyKnown } = resolveServerCanonicalProjectKey({
        liveCanonicalKey: resolveCanonicalKey(serverId, sessionKey),
        persistedCanonicalKey: row?.canonical_project_key,
      });
      return orgUnitSubtreeChecker(
        buildServerSessionOrgUnitTarget({
          serverId,
          sessionName: sessionKey,
          projectName: row?.project_name ?? null,
          canonicalProjectKey,
        }),
        { canonicalKeyKnown },
      );
    }
    return false;
  };

  const sameServer = candidates.sameServer.filter(
    (cand) => cand.kind === QUICK_COLLAB_TARGET_KINDS.MAIN && matchesHostProjectOrSubtree(cand.serverId, cand.sessionKey),
  );
  const remoteServers: QuickCollabCandidatesResponse['remoteServers'] = [];
  for (const srv of candidates.remoteServers) {
    const matched = srv.sessions.filter(
      (cand) => cand.kind === QUICK_COLLAB_TARGET_KINDS.MAIN && matchesHostProjectOrSubtree(cand.serverId, cand.sessionKey),
    );
    if (matched.length > 0) {
      remoteServers.push({ ...srv, sessions: matched });
    }
  }

  return { currentSubs, sameServer, remoteServers };
}
