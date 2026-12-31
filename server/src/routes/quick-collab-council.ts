/**
 * Server-side helpers that isolate the Advisory Council broadcast domain
 * (`@council` / `reviewKind="council"`) from the Quick-Collab roster domain
 * (`@all` / `quick_collab_agents` / `reviewKind="general"`).
 *
 * Extracted into a dedicated module to keep `quick-collab.ts` lean and share
 * council config resolution across both `quick-collab.ts` and `quick-collab-votes.ts`.
 */
import type { Database } from '../db/client.js';
import {
  ADVISORY_COUNCIL_REVIEW_KIND,
  getAdvisoryCouncilConfigFromSession,
  isAdvisoryAdvisorSubSession,
  normalizeAdvisoryCouncilConfig,
  type AdvisoryCouncilConfig,
} from '../../../shared/advisory-council.js';
import {
  extractQuickCollabReferences,
  isQuickCollabCouncilMarker,
  isQuickCollabSubSessionKey,
  sanitizeQuickCollabAlias,
} from '../../../shared/quick-collab-agents.js';
import { extractQuickCollabVoteIdFromPrompt } from '../../../shared/quick-collab-votes.js';

const SUBSESSION_NAME_PREFIX = 'deck_sub_';
export const QUICK_COLLAB_COUNCIL_CORRELATION_PREFIX = 'qcc_council_' as const;

export interface HostAdvisorSubSessionRow {
  id: string;
  server_id: string;
  type: string;
  label: string | null;
  parent_session: string | null;
  closed_at: number | string | null;
  transport_config?: unknown;
  execution_clone_metadata?: string | Record<string, unknown> | null;
}

export interface LiveCouncilTarget {
  serverId: string;
  sessionKey: string;
  alias: string;
  slotId: string | null;
  sub: HostAdvisorSubSessionRow;
}

/** True when a correlationId marks a council broadcast batch. */
export function isCouncilCorrelationId(correlationId: string | null | undefined): boolean {
  return typeof correlationId === 'string' && correlationId.startsWith(QUICK_COLLAB_COUNCIL_CORRELATION_PREFIX);
}

/** True when an outbound displayText carries a canonical `@(council/council)` marker. */
export function hasCouncilBroadcastMarker(displayText: string | null | undefined): boolean {
  if (!displayText) return false;
  return extractQuickCollabReferences(displayText).some((ref) =>
    isQuickCollabCouncilMarker(ref.serverId, ref.sessionKey),
  );
}

/** Load and normalize the host Brain session's persisted Advisory Council config. */
export async function loadHostAdvisoryCouncilConfig(
  db: Database,
  hostServerId: string,
  hostSessionKey: string,
): Promise<AdvisoryCouncilConfig | null> {
  if (!hostServerId || !hostSessionKey) return null;
  const hostSession = await db.queryOne<{ advisory_council_json: string | null; transport_config: unknown }>(
    `SELECT advisory_council_json, transport_config
       FROM sessions
      WHERE server_id = $1 AND name = $2
      LIMIT 1`,
    [hostServerId, hostSessionKey],
  );
  if (!hostSession) return null;
  let stored: AdvisoryCouncilConfig | null = null;
  if (hostSession.advisory_council_json) {
    try {
      stored = normalizeAdvisoryCouncilConfig(JSON.parse(hostSession.advisory_council_json));
    } catch {
      // Fallback to transport_config below.
    }
  }
  return stored ?? getAdvisoryCouncilConfigFromSession(hostSession);
}

/**
 * Load all canonical `${serverId}\0${sessionKey}` keys belonging to the host's
 * Advisory Council (both configured slot sessionNames AND any sub_session owned
 * by this host carrying pinned `transport_config.advisor` metadata).
 *
 * Used to filter legacy/stale advisor rows out of `quick_collab_agents` reads,
 * counts, candidates, `@all` broadcasts, and `general` votes.
 */
export async function loadHostAdvisorSessionKeys(
  db: Database,
  hostServerId: string,
  hostSessionKey: string,
  preloadedConfig?: AdvisoryCouncilConfig | null,
): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!hostServerId || !hostSessionKey) return keys;
  const config = preloadedConfig !== undefined
    ? preloadedConfig
    : await loadHostAdvisoryCouncilConfig(db, hostServerId, hostSessionKey);
  if (config) {
    for (const slot of config.slots) {
      if (slot.sessionName?.trim()) {
        keys.add(`${hostServerId}\0${slot.sessionName.trim()}`);
      }
    }
  }
  // Also catch any advisor sub-session owned by this host (even if dropped from
  // config JSON or left over from pre-decoupling sync).
  const subs = await db.query<HostAdvisorSubSessionRow>(
    `SELECT id, server_id, type, label, parent_session, closed_at, transport_config
       FROM sub_sessions
      WHERE server_id = $1
        AND parent_session = $2`,
    [hostServerId, hostSessionKey],
  );
  for (const sub of subs) {
    if (isAdvisoryAdvisorSubSession({ transport_config: sub.transport_config })) {
      keys.add(`${hostServerId}\0${SUBSESSION_NAME_PREFIX}${sub.id}`);
    }
  }
  return keys;
}

/**
 * Resolve the host Brain's live Advisory Council targets in slot order.
 * Only non-closed, non-clone advisor sub-sessions owned by this host (and/or
 * explicitly bound in `advisory_council_json` slots) are returned.
 */
export async function loadLiveCouncilTargetsForHost(
  db: Database,
  hostServerId: string,
  hostSessionKey: string,
): Promise<LiveCouncilTarget[]> {
  if (!hostServerId || !hostSessionKey) return [];
  const config = await loadHostAdvisoryCouncilConfig(db, hostServerId, hostSessionKey);
  const subs = await db.query<HostAdvisorSubSessionRow>(
    `SELECT id, server_id, type, label, parent_session, closed_at, transport_config, execution_clone_metadata
       FROM sub_sessions
      WHERE server_id = $1
        AND closed_at IS NULL
        AND execution_clone_metadata IS NULL`,
    [hostServerId],
  );
  const subByKey = new Map<string, HostAdvisorSubSessionRow>();
  for (const sub of subs) {
    subByKey.set(`${SUBSESSION_NAME_PREFIX}${sub.id}`, sub);
  }

  const out: LiveCouncilTarget[] = [];
  const seen = new Set<string>();
  const pushTarget = (sessionKey: string, rawAlias: string | null | undefined, slotId: string | null): void => {
    const sub = subByKey.get(sessionKey);
    if (!sub) return;
    if (sub.parent_session && sub.parent_session !== hostSessionKey) return;
    if (seen.has(sessionKey)) return;
    seen.add(sessionKey);
    const alias = sanitizeQuickCollabAlias(rawAlias)
      ?? sanitizeQuickCollabAlias(sub.label)
      ?? sessionKey;
    out.push({
      serverId: hostServerId,
      sessionKey,
      alias,
      slotId,
      sub,
    });
  };

  if (config) {
    for (const slot of config.slots) {
      if (slot.sessionName?.trim()) {
        pushTarget(slot.sessionName.trim(), slot.roleLabel, slot.slotId);
      }
    }
  }
  return out;
}

/**
 * Filter out `quick_collab_agents` rows that point at the host's own Advisory
 * Council advisor sub-sessions so stale pre-decoupling rows never pollute
 * lists, counts, `@all` broadcasts, or `general` votes.
 */
export async function filterOutHostAdvisorRows<T extends { target_server_id: string; target_session_key: string }>(
  db: Database,
  hostServerId: string,
  hostSessionKey: string,
  rows: readonly T[],
): Promise<T[]> {
  if (rows.length === 0) return [];
  const hasCandidateSub = rows.some(
    (r) => r.target_server_id === hostServerId && isQuickCollabSubSessionKey(r.target_session_key),
  );
  if (!hasCandidateSub) return [...rows];
  const advisorKeys = await loadHostAdvisorSessionKeys(db, hostServerId, hostSessionKey);
  if (advisorKeys.size === 0) return [...rows];
  return rows.filter((r) => !advisorKeys.has(`${r.target_server_id}\0${r.target_session_key}`));
}

/**
 * Classify whether a persisted message row belongs to the Advisory Council domain
 * using ONLY authoritative persisted domain identifiers — never arbitrary prose
 * or `@(council/council)` capsules embedded inside an ordinary broadcast's body
 * or `origin_display_text`.
 *
 * Rules:
 * 1. `qcc_council_*` correlationId -> council (`true`).
 * 2. `vote:qcv_*` correlationId -> look up `quick_collab_votes.review_kind`.
 * 3. Any other non-empty `qcc_*` correlationId -> ordinary quick-collab (`false`).
 * 4. Legacy rows lacking a `qcc_*` / `vote:qcv_*` correlationId -> fall back to
 *    matching a real vote ID in `quick_collab_votes`.
 */
export async function isCouncilMessageRow(
  db: Database,
  row: { correlation_id?: string | null; origin_display_text?: string | null; origin_body?: string | null; body?: string | null },
): Promise<boolean> {
  if (isCouncilCorrelationId(row.correlation_id)) return true;
  if (typeof row.correlation_id === 'string' && row.correlation_id.startsWith('vote:qcv_')) {
    const voteId = row.correlation_id.slice('vote:'.length);
    const vote = await db.queryOne<{ review_kind: string | null }>(
      `SELECT review_kind FROM quick_collab_votes WHERE id = $1 LIMIT 1`,
      [voteId],
    );
    return vote?.review_kind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL;
  }
  if (typeof row.correlation_id === 'string' && row.correlation_id.startsWith('qcc_')) {
    return false;
  }
  const legacyVoteId = extractQuickCollabVoteIdFromPrompt(row.origin_body ?? row.body ?? '');
  if (!legacyVoteId) return false;
  const vote = await db.queryOne<{ review_kind: string | null }>(
    `SELECT review_kind FROM quick_collab_votes WHERE id = $1 LIMIT 1`,
    [legacyVoteId],
  );
  return vote?.review_kind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL;
}

/**
 * Synchronous domain classifier for a row when referenced vote `review_kind`
 * values have already been batch-loaded (used to filter `recentContext` without
 * N+1 queries or scanning ordinary message prose).
 */
export function isCouncilContextRow(
  row: { correlation_id?: string | null; origin_body?: string | null; body?: string | null },
  councilVoteIds: ReadonlySet<string>,
): boolean {
  if (isCouncilCorrelationId(row.correlation_id)) return true;
  if (typeof row.correlation_id === 'string' && row.correlation_id.startsWith('vote:qcv_')) {
    return councilVoteIds.has(row.correlation_id.slice('vote:'.length));
  }
  if (typeof row.correlation_id === 'string' && row.correlation_id.startsWith('qcc_')) {
    return false;
  }
  const legacyVoteId = extractQuickCollabVoteIdFromPrompt(row.origin_body ?? row.body ?? '');
  return legacyVoteId ? councilVoteIds.has(legacyVoteId) : false;
}
