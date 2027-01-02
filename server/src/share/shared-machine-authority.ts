import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { Database } from '../db/client.js';
import { resolveEffectiveShareCoverage } from '../db/tab-sharing.js';
import { resolveServerMembershipRole } from '../security/authorization.js';
import {
  isPrivateDeviceBlockedForActorOnSource,
  isSharedOrContributedServer,
  isWholeServerShareUser,
} from '../security/server-share-boundary.js';
import { isUserStatusActive } from '../../../shared/user-status.js';
import {
  TURN_AUTHORITY_TOKEN_PREFIX,
  type OwnerMachineAuthorityClaims,
  type SharedMachineAuthorityClaims,
} from '../../../shared/shared-machine-authority.js';
import type { ShareTarget } from '../../../shared/tab-sharing.js';
import {
  MACHINE_DENIAL_REASON,
  evaluateMachineAction,
  type MachineAction,
  type MachineDenialReason,
} from '../../../shared/machine-access-policy.js';
import {
  canOperateControlledMachine,
  listAccessibleControlledMachines,
  resolveControlledMachineOperatorAccess,
  resolveHostCliControlledMachineOperatorAccess,
  type ControlledMachineOperatorAccessRow,
} from './machine-access.js';
import {
  isHostCliControlEnabled,
  resolveHostCliControlPolicy,
  resolveHostCliControlPolicyForAdmission,
  resolveHostCliControlPolicyFresh,
} from './host-cli-control.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import {
  MACHINE_ACTION_ADMISSION_CACHE_TTL_MS,
  getAdmissionAuthExpiry,
  readDbAdmissionEpoch,
  recordAdmissionAuthExpiry,
  recordAdmissionDbEpoch,
  recordAdmissionExpiry,
  scopeKeysForAdmissionCheck,
  withSubCacheLookup,
  type CachedMachineActionAdmission,
} from './machine-admission-cache.js';

/** Active participant turn-grant idle ceiling; verified use slides expiry forward while owner grants remain bound to live WS/owner status. */
export const TURN_AUTHORITY_TTL_MS = 30 * 60 * 1000;
const MAX_SUB_SESSION_TREE_DEPTH = 16;

export interface TurnAuthorityGrantRecord {
  tokenHash: string;
  serverId: string;
  rootSessionName: string;
  sessionName: string;
  projectName: string;
  actorUserId: string;
  ownerUserId: string;
  kind: 'owner' | 'participant';
  shareTarget?: ShareTarget;
  accessOrigin?: 'share' | 'server-member';
  actionId: string;
  createdAt: number;
  lastUsedAt: number;
  /** `null` for `kind === 'owner'` (never wall-clock expires while WS & owner status remain valid). */
  expiresAt: number | null;
}

const STORE_SYMBOL = Symbol.for('imcodes.server.turnAuthorityGrantStore.v1');
export interface TurnAuthorityGrantStore {
  grantsByHash: Map<string, TurnAuthorityGrantRecord>;
  hashesByTree: Map<string, Set<string>>;
  hashesByServer: Map<string, Set<string>>;
}
const podGrantStoreAls = new AsyncLocalStorage<TurnAuthorityGrantStore>();

export function createTurnAuthorityGrantStoreForTests(): TurnAuthorityGrantStore {
  return {
    grantsByHash: new Map(),
    hashesByTree: new Map(),
    hashesByServer: new Map(),
  };
}

export function withTurnAuthorityGrantStoreForTests<T>(
  store: TurnAuthorityGrantStore,
  fn: () => T,
): T {
  return podGrantStoreAls.run(store, fn);
}

function getGrantStore(): TurnAuthorityGrantStore {
  const scoped = podGrantStoreAls.getStore();
  if (scoped) return scoped;
  const g = globalThis as Record<symbol, TurnAuthorityGrantStore | undefined>;
  if (!g[STORE_SYMBOL]) {
    g[STORE_SYMBOL] = createTurnAuthorityGrantStoreForTests();
  }
  return g[STORE_SYMBOL]!;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function treeKey(serverId: string, rootSessionName: string): string {
  return `${serverId}\u0000${rootSessionName}`;
}

function deleteGrantByHash(tokenHash: string): boolean {
  const { grantsByHash, hashesByTree, hashesByServer } = getGrantStore();
  const existing = grantsByHash.get(tokenHash);
  if (!existing) return false;
  grantsByHash.delete(tokenHash);
  const tKey = treeKey(existing.serverId, existing.rootSessionName);
  const treeSet = hashesByTree.get(tKey);
  if (treeSet) {
    treeSet.delete(tokenHash);
    if (treeSet.size === 0) hashesByTree.delete(tKey);
  }
  const serverSet = hashesByServer.get(existing.serverId);
  if (serverSet) {
    serverSet.delete(tokenHash);
    if (serverSet.size === 0) hashesByServer.delete(existing.serverId);
  }
  return true;
}

/** Delete every active turn grant for a single `(serverId, rootSessionName)` main-session tree. */
export function revokeTurnAuthorityGrantsForTree(serverId: string, rootSessionName: string): number {
  const { hashesByTree } = getGrantStore();
  const treeSet = hashesByTree.get(treeKey(serverId, rootSessionName));
  if (!treeSet || treeSet.size === 0) return 0;
  let removed = 0;
  for (const tokenHash of [...treeSet]) {
    if (deleteGrantByHash(tokenHash)) removed += 1;
  }
  return removed;
}

/**
 * Revoke a tree's active grant only when its stored `tokenHash` matches the daemon's
 * idle notification, preventing a late revoke from deleting a freshly minted replacement turn.
 */
export function revokeTurnAuthorityGrantByHash(
  serverId: string,
  rootSessionName: string,
  tokenHash: string,
): boolean {
  const { grantsByHash } = getGrantStore();
  const normalized = tokenHash.trim().toLowerCase();
  const grant = grantsByHash.get(normalized);
  if (!grant || grant.serverId !== serverId || grant.rootSessionName !== rootSessionName) return false;
  return deleteGrantByHash(normalized);
}

/** Revoke a live turn grant by raw opaque token for a specific source serverId (any tree). */
export function revokeTurnAuthorityGrantByToken(serverId: string, token: string): boolean {
  if (!token) return false;
  const { grantsByHash } = getGrantStore();
  const tokenHash = sha256Hex(token);
  const grant = grantsByHash.get(tokenHash);
  if (!grant || grant.serverId !== serverId) return false;
  return deleteGrantByHash(tokenHash);
}

function confirmAndSlideLocalGrantRecord(
  tokenHash: string,
  expectedGrant: TurnAuthorityGrantRecord,
  now: number,
): boolean {
  const { grantsByHash } = getGrantStore();
  const live = grantsByHash.get(tokenHash);
  if (live !== expectedGrant) return false;
  if (live.expiresAt !== null && live.expiresAt <= now) {
    deleteGrantByHash(tokenHash);
    return false;
  }
  live.lastUsedAt = now;
  if (live.kind !== 'owner' && live.expiresAt !== null) {
    live.expiresAt = Math.max(live.expiresAt, now + TURN_AUTHORITY_TTL_MS);
  }
  return true;
}

function reconfirmLocalTurnAuthorityGrantLiveness(input: {
  tokenHash: string;
  serverId: string;
  expectedCreatedAt: number;
  now: number;
}): boolean {
  const { grantsByHash } = getGrantStore();
  const live = grantsByHash.get(input.tokenHash);
  if (!live || live.serverId !== input.serverId || live.createdAt !== input.expectedCreatedAt) return false;
  if (live.expiresAt !== null && live.expiresAt <= input.now) {
    deleteGrantByHash(input.tokenHash);
    return false;
  }
  return true;
}

/** Delete every active turn grant associated with a disconnected/replaced daemon server WS. */
export function revokeAllTurnAuthorityGrantsForServer(serverId: string): number {
  const { hashesByServer } = getGrantStore();
  const serverSet = hashesByServer.get(serverId);
  if (!serverSet || serverSet.size === 0) return 0;
  let removed = 0;
  for (const tokenHash of [...serverSet]) {
    if (deleteGrantByHash(tokenHash)) removed += 1;
  }
  return removed;
}

/** Delete active owner-kind turn grants on `serverId` without disturbing participant grants. */
export function revokeOwnerTurnAuthorityGrantsForServer(serverId: string): number {
  const { grantsByHash, hashesByServer } = getGrantStore();
  const serverSet = hashesByServer.get(serverId);
  if (!serverSet || serverSet.size === 0) return 0;
  let removed = 0;
  for (const tokenHash of [...serverSet]) {
    const grant = grantsByHash.get(tokenHash);
    if (!grant || grant.kind !== 'owner') continue;
    if (deleteGrantByHash(tokenHash)) removed += 1;
  }
  return removed;
}

/** Synchronous in-memory liveness check for server input caching. Never logs or leaks the token. */
export function isTurnAuthorityGrantActive(token: string | undefined | null, now = Date.now()): boolean {
  if (!token) return false;
  const { grantsByHash } = getGrantStore();
  const grant = grantsByHash.get(sha256Hex(token));
  if (!grant) return false;
  return grant.expiresAt === null || grant.expiresAt > now;
}

export function isTokenHashParticipantGrant(serverId: string, tokenHash: string, now = Date.now()): boolean {
  const normalized = tokenHash.trim().toLowerCase();
  if (!normalized) return false;
  const { grantsByHash } = getGrantStore();
  const grant = grantsByHash.get(normalized);
  if (!grant || grant.serverId !== serverId) return false;
  if (grant.expiresAt !== null && grant.expiresAt <= now) {
    deleteGrantByHash(normalized);
    return false;
  }
  return grant.kind === 'participant';
}

export function hasActiveParticipantGrantForTree(
  serverId: string,
  rootSessionName: string,
  now = Date.now(),
): boolean {
  const { grantsByHash, hashesByTree } = getGrantStore();
  const treeSet = hashesByTree.get(treeKey(serverId, rootSessionName));
  if (!treeSet || treeSet.size === 0) return false;
  for (const tokenHash of [...treeSet]) {
    const grant = grantsByHash.get(tokenHash);
    if (!grant) continue;
    if (grant.expiresAt !== null && grant.expiresAt <= now) {
      deleteGrantByHash(tokenHash);
      continue;
    }
    if (grant.kind === 'participant') return true;
  }
  return false;
}

export function hasActiveParticipantGrantForServer(
  serverId: string,
  now = Date.now(),
): boolean {
  const { grantsByHash, hashesByServer } = getGrantStore();
  const serverSet = hashesByServer.get(serverId);
  if (!serverSet || serverSet.size === 0) return false;
  for (const tokenHash of [...serverSet]) {
    const grant = grantsByHash.get(tokenHash);
    if (!grant) continue;
    if (grant.expiresAt !== null && grant.expiresAt <= now) {
      deleteGrantByHash(tokenHash);
      continue;
    }
    if (grant.kind === 'participant') return true;
  }
  return false;
}

export function clearTurnAuthorityGrantsForTests(): void {
  const { grantsByHash, hashesByTree, hashesByServer } = getGrantStore();
  grantsByHash.clear();
  hashesByTree.clear();
  hashesByServer.clear();
}

export function getTurnAuthorityGrantCountForTests(): number {
  return getGrantStore().grantsByHash.size;
}

function mintTreeAuthorityGrant(input: {
  serverId: string;
  rootSessionName: string;
  sessionName: string;
  projectName: string;
  actorUserId: string;
  ownerUserId: string;
  kind: 'owner' | 'participant';
  shareTarget?: ShareTarget;
  accessOrigin?: 'share' | 'server-member';
  actionId: string;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  // Every new turn or sender switch on the tree immediately invalidates all prior grants on that tree.
  revokeTurnAuthorityGrantsForTree(input.serverId, input.rootSessionName);

  const token = `${TURN_AUTHORITY_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(token);
  const record: TurnAuthorityGrantRecord = {
    tokenHash,
    serverId: input.serverId,
    rootSessionName: input.rootSessionName,
    sessionName: input.sessionName,
    projectName: input.projectName,
    actorUserId: input.actorUserId,
    ownerUserId: input.ownerUserId,
    kind: input.kind,
    ...(input.shareTarget ? { shareTarget: input.shareTarget } : {}),
    ...(input.accessOrigin ? { accessOrigin: input.accessOrigin } : {}),
    actionId: input.actionId,
    createdAt: now,
    lastUsedAt: now,
    expiresAt: input.kind === 'owner' ? null : now + TURN_AUTHORITY_TTL_MS,
  };
  const { grantsByHash, hashesByTree, hashesByServer } = getGrantStore();
  grantsByHash.set(tokenHash, record);
  const tKey = treeKey(input.serverId, input.rootSessionName);
  let treeSet = hashesByTree.get(tKey);
  if (!treeSet) {
    treeSet = new Set();
    hashesByTree.set(tKey, treeSet);
  }
  treeSet.add(tokenHash);
  let serverSet = hashesByServer.get(input.serverId);
  if (!serverSet) {
    serverSet = new Set();
    hashesByServer.set(input.serverId, serverSet);
  }
  serverSet.add(tokenHash);
  return token;
}

export function issueSharedMachineAuthority(
  claims: SharedMachineAuthorityClaims,
  _signingKey?: string,
  options?: { now?: number },
): string {
  const rootSessionName = claims.rootSessionName?.trim() || claims.sessionName;
  return mintTreeAuthorityGrant({
    serverId: claims.sourceServerId,
    rootSessionName,
    sessionName: claims.sessionName,
    projectName: claims.projectName,
    actorUserId: claims.sub,
    ownerUserId: claims.ownerUserId ?? claims.sub,
    kind: 'participant',
    shareTarget: claims.shareTarget,
    actionId: claims.actionId,
    now: options?.now,
  });
}

export function issueOwnerMachineAuthority(
  claims: OwnerMachineAuthorityClaims,
  _signingKey?: string,
  options?: { now?: number },
): string {
  const rootSessionName = claims.rootSessionName?.trim() || claims.sessionName;
  return mintTreeAuthorityGrant({
    serverId: claims.sourceServerId,
    rootSessionName,
    sessionName: claims.sessionName,
    projectName: claims.projectName,
    actorUserId: claims.sub,
    ownerUserId: claims.sub,
    kind: 'owner',
    actionId: claims.actionId,
    now: options?.now,
  });
}

async function isVerifiedRealServerOwner(
  db: Database,
  serverId: string,
  userId: string,
  now: number,
): Promise<boolean> {
  if (!serverId || !userId) return false;
  const row = await db.queryOne<{ user_id: string; user_status: string | null }>(
    `SELECT s.user_id, u.status AS user_status
       FROM servers s
       LEFT JOIN users u ON u.id = $2
      WHERE s.id = $1
      LIMIT 1`,
    [serverId, userId],
  );
  if (!row || row.user_id !== userId) return false;
  if (await isWholeServerShareUser(db, serverId, userId, now)) return false;
  return isUserStatusActive(row.user_status);
}

export type SessionBinding = {
  rootSessionName: string;
  projectName: string;
  parentSessionName: string | null;
  subSessionId: string | null;
  ancestorSubSessionIds: Set<string>;
};

export async function readSessionBinding(
  db: Database,
  sourceServerId: string,
  sessionName: string,
): Promise<SessionBinding | null> {
  const initialSubSessionId = sessionName.match(/^deck_sub_([A-Za-z0-9_-]+)$/)?.[1] ?? null;
  if (initialSubSessionId) {
    let currentSessionName = sessionName;
    let immediateParent: string | null = null;
    let resolvedProjectName = '';
    const ancestorSubSessionIds = new Set<string>();
    const visitedSessions = new Set<string>();

    for (let depth = 0; depth < MAX_SUB_SESSION_TREE_DEPTH; depth += 1) {
      if (visitedSessions.has(currentSessionName)) break;
      visitedSessions.add(currentSessionName);
      const subId = currentSessionName.match(/^deck_sub_([A-Za-z0-9_-]+)$/)?.[1];
      if (!subId) break;
      const row = await db.queryOne<{ project_name: string | null; parent_session: string | null }>(
        `SELECT s.project_name, ss.parent_session
           FROM sub_sessions ss
           LEFT JOIN sessions s ON s.server_id = ss.server_id AND s.name = ss.parent_session
          WHERE ss.server_id = $1 AND ss.id = $2 AND ss.closed_at IS NULL
          LIMIT 1`,
        [sourceServerId, subId],
      );
      if (!row) {
        return depth === 0 ? null : {
          rootSessionName: currentSessionName,
          projectName: resolvedProjectName,
          parentSessionName: immediateParent,
          subSessionId: initialSubSessionId,
          ancestorSubSessionIds,
        };
      }
      ancestorSubSessionIds.add(subId);
      if (depth === 0) immediateParent = row.parent_session;
      if (typeof row.project_name === 'string' && row.project_name) {
        resolvedProjectName = row.project_name;
      }
      if (!row.parent_session) {
        return {
          rootSessionName: currentSessionName,
          projectName: resolvedProjectName,
          parentSessionName: immediateParent,
          subSessionId: initialSubSessionId,
          ancestorSubSessionIds,
        };
      }
      if (!/^deck_sub_[A-Za-z0-9_-]+$/.test(row.parent_session)) {
        if (!resolvedProjectName) {
          const mainRow = await db.queryOne<{ project_name: string }>(
            'SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
            [sourceServerId, row.parent_session],
          );
          if (mainRow?.project_name) resolvedProjectName = mainRow.project_name;
        }
        return {
          rootSessionName: row.parent_session,
          projectName: resolvedProjectName,
          parentSessionName: immediateParent,
          subSessionId: initialSubSessionId,
          ancestorSubSessionIds,
        };
      }
      currentSessionName = row.parent_session;
    }

    return {
      rootSessionName: currentSessionName,
      projectName: resolvedProjectName,
      parentSessionName: immediateParent,
      subSessionId: initialSubSessionId,
      ancestorSubSessionIds,
    };
  }
  const row = await db.queryOne<{ project_name: string }>(
    'SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1',
    [sourceServerId, sessionName],
  );
  return row
    ? {
        rootSessionName: sessionName,
        projectName: row.project_name,
        parentSessionName: null,
        subSessionId: null,
        ancestorSubSessionIds: new Set(),
      }
    : null;
}

export async function resolveTreeRootForSession(
  db: Database,
  sourceServerId: string,
  sessionName: string,
): Promise<{ rootSessionName: string; projectName: string | null } | null> {
  const binding = await readSessionBinding(db, sourceServerId, sessionName);
  return binding ? { rootSessionName: binding.rootSessionName, projectName: binding.projectName } : null;
}

function targetCoversBinding(target: ShareTarget, sessionName: string, binding: SessionBinding): boolean {
  if (target.kind === 'server') return true;
  if (target.kind === 'main') {
    return target.sessionName === sessionName
      || target.sessionName === binding.rootSessionName
      || target.sessionName === binding.parentSessionName;
  }
  return binding.ancestorSubSessionIds.has(target.subSessionId) || target.subSessionId === binding.subSessionId;
}

export async function issueSharedMachineAuthorityForSession(
  db: Database,
  input: {
    actorUserId: string;
    sourceServerId: string;
    sessionName: string;
    shareTarget: ShareTarget;
    actionId: string;
    signingKey?: string;
    now?: number;
    accessOrigin?: 'share' | 'server-member';
    /** Optional synchronous pre-commit guard checked atomically right before replacing any live tree grant. */
    shouldCommit?: () => boolean;
  },
): Promise<string | null> {
  const binding = await readSessionBinding(db, input.sourceServerId, input.sessionName);
  if (!binding || !targetCoversBinding(input.shareTarget, input.sessionName, binding)) return null;
  if (input.shouldCommit && !input.shouldCommit()) return null;
  return mintTreeAuthorityGrant({
    serverId: input.sourceServerId,
    rootSessionName: binding.rootSessionName,
    sessionName: input.sessionName,
    projectName: binding.projectName ?? '',
    actorUserId: input.actorUserId,
    ownerUserId: '',
    kind: 'participant',
    shareTarget: input.shareTarget,
    ...(input.accessOrigin ? { accessOrigin: input.accessOrigin } : {}),
    actionId: input.actionId,
    now: input.now,
  });
}

export function revokeOwnerTurnAuthorityHashIfPresent(
  serverId: string,
  rootSessionName: string,
  tokenHash: string | undefined,
): boolean {
  const normalized = tokenHash?.trim().toLowerCase();
  if (!normalized) return false;
  const existing = getGrantStore().grantsByHash.get(normalized);
  if (!existing || existing.serverId !== serverId || existing.rootSessionName !== rootSessionName) return false;
  if (existing.kind !== 'owner') return false;
  return deleteGrantByHash(normalized);
}

export type OwnerRefreshEligibilityResult =
  | { ok: true; mode: 'absent_owner'; rootSessionName: string; projectName: string }
  | {
      ok: false;
      reason:
        | 'participant_turn_forbidden'
        | 'permission_denied'
        | 'session_not_found'
        | 'shared_tree_turn_unverified'
        | 'unavailable';
    };

/**
 * Verify strictly from PostgreSQL + live RAM grant state whether an owner turn-authority
 * refresh request on `sessionName` can safely clear stale `trg_` and continue in
 * cross-pod `absent_owner` mode across restarts and Pod rolls.
 */
export async function resolveOwnerRefreshEligibility(
  db: Database,
  input: {
    serverId: string;
    ownerUserId: string;
    sessionName: string;
    staleTokenHash?: string;
    now?: number;
  },
): Promise<OwnerRefreshEligibilityResult> {
  const now = input.now ?? Date.now();
  if (
    typeof (db as { queryOne?: unknown })?.queryOne !== 'function'
    || typeof (db as { query?: unknown })?.query !== 'function'
  ) {
    return { ok: false, reason: 'unavailable' };
  }
  if (input.staleTokenHash && isTokenHashParticipantGrant(input.serverId, input.staleTokenHash, now)) {
    return { ok: false, reason: 'participant_turn_forbidden' };
  }
  const binding = await readSessionBinding(db, input.serverId, input.sessionName);
  if (!binding) {
    return { ok: false, reason: 'session_not_found' };
  }
  if (!await isVerifiedRealServerOwner(db, input.serverId, input.ownerUserId, now)) {
    return { ok: false, reason: 'permission_denied' };
  }
  if (hasActiveParticipantGrantForTree(input.serverId, binding.rootSessionName, now)) {
    return { ok: false, reason: 'participant_turn_forbidden' };
  }
  const treeSessionNames = Array.from(new Set([
    binding.rootSessionName,
    ...(binding.parentSessionName ? [binding.parentSessionName] : []),
    input.sessionName,
  ].filter(Boolean)));
  const treeSubIds = Array.from(new Set([
    ...(binding.subSessionId ? [binding.subSessionId] : []),
    ...binding.ancestorSubSessionIds,
  ].filter(Boolean)));
  const shareResult = await db.query<{ shared?: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM server_shares
          WHERE server_id = $1
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         SELECT 1 FROM session_shares
          WHERE server_id = $1
            AND session_name = ANY($3::text[])
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)
       )
       OR EXISTS (
         WITH RECURSIVE tree_subs(id) AS (
           SELECT id FROM sub_sessions
            WHERE server_id = $1 AND closed_at IS NULL AND parent_session = ANY($3::text[])
           UNION
           SELECT ss.id FROM sub_sessions ss
           JOIN tree_subs t ON ss.parent_session = ('deck_sub_' || t.id)
            WHERE ss.server_id = $1 AND ss.closed_at IS NULL
         )
         SELECT 1 FROM sub_session_shares sh
          WHERE sh.server_id = $1
            AND sh.revoked_at IS NULL
            AND (sh.expires_at IS NULL OR sh.expires_at > $2)
            AND (
              sh.sub_session_id = ANY($4::text[])
              OR sh.sub_session_id IN (SELECT id FROM tree_subs)
            )
       )
     ) AS shared`,
    [input.serverId, now, treeSessionNames, treeSubIds],
  ) as unknown;
  const shareRows = Array.isArray(shareResult)
    ? shareResult
    : (shareResult as { rows?: Array<{ shared?: boolean }> })?.rows;
  if (!Array.isArray(shareRows) || shareRows.length === 0 || typeof shareRows[0]?.shared !== 'boolean') {
    return { ok: false, reason: 'unavailable' };
  }
  const hostExposed = shareRows[0].shared || await isSharedOrContributedServer(db, input.serverId, now);
  if (hostExposed) {
    const cliPolicy = await resolveHostCliControlPolicy(db, {
      sourceServerId: input.serverId,
      sourceOwnerUserId: input.ownerUserId,
      authorityKind: 'absent',
      now,
    });
    if (!cliPolicy.enabled) {
      return { ok: false, reason: 'shared_tree_turn_unverified' };
    }
  }
  const postNow = Date.now();
  if (
    (input.staleTokenHash && isTokenHashParticipantGrant(input.serverId, input.staleTokenHash, postNow))
    || hasActiveParticipantGrantForTree(input.serverId, binding.rootSessionName, postNow)
  ) {
    return { ok: false, reason: 'participant_turn_forbidden' };
  }
  return {
    ok: true,
    mode: 'absent_owner',
    rootSessionName: binding.rootSessionName,
    projectName: binding.projectName,
  };
}

export async function issueOwnerMachineAuthorityForSession(
  db: Database,
  input: {
    actorUserId: string;
    sourceServerId: string;
    sessionName: string;
    projectName?: string;
    actionId: string;
    signingKey?: string;
    now?: number;
    /** Optional synchronous pre-commit guard checked atomically right before replacing any live tree grant. */
    shouldCommit?: () => boolean;
    /**
     * When true and Host CLI Control is enabled for the owner on `sourceServerId`,
     * skip minting an ephemeral single-pod RAM `trg_` token (still revoking any prior
     * tree grant so owner takeover immediately invalidates prior participant tokens).
     */
    skipMintWhenCliControlEnabled?: boolean;
  },
): Promise<string | null> {
  const now = input.now ?? Date.now();
  if (!input.sessionName) return null;
  if (!await isVerifiedRealServerOwner(db, input.sourceServerId, input.actorUserId, now)) return null;
  const hasExplicitProjectName = typeof input.projectName === 'string' && input.projectName.length > 0;
  const isSubSession = /^deck_sub_[A-Za-z0-9_-]+$/.test(input.sessionName);
  const binding = (!hasExplicitProjectName || isSubSession)
    ? await readSessionBinding(db, input.sourceServerId, input.sessionName)
    : null;
  const skipForCliControl = Boolean(
    input.skipMintWhenCliControlEnabled
    && await isHostCliControlEnabled(db, input.sourceServerId, input.actorUserId, 'owner'),
  );
  // Check shouldCommit synchronously right before revoking or minting so no await sits between guard and commit.
  if (input.shouldCommit && !input.shouldCommit()) return null;
  const rootSessionName = binding?.rootSessionName ?? input.sessionName;
  if (skipForCliControl) {
    revokeTurnAuthorityGrantsForTree(input.sourceServerId, rootSessionName);
    return null;
  }
  const resolvedProjectName = hasExplicitProjectName
    ? input.projectName!
    : (binding?.projectName ?? '');
  return mintTreeAuthorityGrant({
    serverId: input.sourceServerId,
    rootSessionName,
    sessionName: input.sessionName,
    projectName: resolvedProjectName,
    actorUserId: input.actorUserId,
    ownerUserId: input.actorUserId,
    kind: 'owner',
    actionId: input.actionId,
    now,
  });
}

export type SharedMachineAuthorityDecision =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | {
      kind: 'owner';
      actorUserId: string;
      sessionName: string;
      rootSessionName: string;
      projectName: string;
      tokenHash: string;
      grantCreatedAt: number;
    }
  | {
      kind: 'participant';
      actorUserId: string;
      sessionName: string;
      rootSessionName: string;
      projectName: string;
      shareTarget?: ShareTarget;
      actionId: string;
      tokenHash: string;
      grantCreatedAt: number;
    };

export type SharedMachineAuthorityInvalidReason = 'turn_authority_invalidated' | 'permission_denied';

const invalidReasonForDecision = new WeakMap<object, SharedMachineAuthorityInvalidReason>();
const sourceShareExpiryForDecision = new WeakMap<object, number>();
const sourceShareExpiryForUser = new WeakMap<object, number>();

function parseFiniteExpiryMs(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function cloneOperatorAccessRow(row: ControlledMachineOperatorAccessRow): ControlledMachineOperatorAccessRow {
  return {
    ...row,
    ...(Array.isArray(row.team_ids) ? { team_ids: [...row.team_ids] } : {}),
    ...(Array.isArray(row.team_names) ? { team_names: [...row.team_names] } : {}),
    ...(Array.isArray(row.controlled_capabilities) ? { controlled_capabilities: [...row.controlled_capabilities] } : {}),
  };
}

function clonePositiveAdmission(
  admission: Extract<MachineActionAdmission, { ok: true }>,
): Extract<MachineActionAdmission, { ok: true }> {
  return {
    ...admission,
    target: cloneOperatorAccessRow(admission.target),
  };
}

export function getSharedMachineAuthorityInvalidReason(
  decision: SharedMachineAuthorityDecision,
): SharedMachineAuthorityInvalidReason | undefined {
  return invalidReasonForDecision.get(decision);
}

function invalidAuthorityDecision(reason: SharedMachineAuthorityInvalidReason): SharedMachineAuthorityDecision {
  const decision: SharedMachineAuthorityDecision = { kind: 'invalid' };
  invalidReasonForDecision.set(decision, reason);
  return decision;
}

/**
 * Verify the server-stateful in-memory opaque turn grant (single-process RAM Map)
 * and re-read the live share grant or owner identity from DB. Reconfirms live grant presence
 * after every DB await before sliding TTL so concurrent revocation rejects in-flight admissions.
 */
export async function resolveSharedMachineAuthority(
  db: Database,
  input: {
    token: string | undefined;
    signingKey?: string;
    authenticatedSourceServerId: string;
    sourceOwnerUserId?: string;
    now: number;
  },
): Promise<SharedMachineAuthorityDecision> {
  if (!input.token) return { kind: 'absent' };
  const tokenHash = sha256Hex(input.token);
  const now = input.now;
  const grant = getGrantStore().grantsByHash.get(tokenHash);

  if (!grant || grant.serverId !== input.authenticatedSourceServerId) {
    return invalidAuthorityDecision('turn_authority_invalidated');
  }
  if (grant.expiresAt !== null && grant.expiresAt <= now) {
    deleteGrantByHash(tokenHash);
    return invalidAuthorityDecision('turn_authority_invalidated');
  }

  if (grant.kind === 'owner') {
    if (input.sourceOwnerUserId && grant.actorUserId !== input.sourceOwnerUserId) {
      return invalidAuthorityDecision('permission_denied');
    }
    if (!await isVerifiedRealServerOwner(db, input.authenticatedSourceServerId, grant.actorUserId, now)) {
      return invalidAuthorityDecision('permission_denied');
    }
    if (grant.projectName) {
      const binding = await readSessionBinding(db, input.authenticatedSourceServerId, grant.sessionName);
      if (binding && binding.projectName && binding.projectName !== grant.projectName) {
        return invalidAuthorityDecision('permission_denied');
      }
    }
    if (!confirmAndSlideLocalGrantRecord(tokenHash, grant, now)) {
      return invalidAuthorityDecision('turn_authority_invalidated');
    }
    return {
      kind: 'owner',
      actorUserId: grant.actorUserId,
      sessionName: grant.sessionName,
      rootSessionName: grant.rootSessionName,
      projectName: grant.projectName,
      tokenHash: grant.tokenHash,
      grantCreatedAt: grant.createdAt,
    };
  }

  const shareTarget = grant.shareTarget;
  if (!shareTarget || shareTarget.serverId !== input.authenticatedSourceServerId) {
    return invalidAuthorityDecision('permission_denied');
  }
  if (!grant.projectName && shareTarget.kind !== 'subsession') {
    return invalidAuthorityDecision('permission_denied');
  }
  const binding = await readSessionBinding(db, input.authenticatedSourceServerId, grant.sessionName);
  if (!binding
    || (grant.projectName && binding.projectName && binding.projectName !== grant.projectName)
    || !targetCoversBinding(shareTarget, grant.sessionName, binding)) {
    return invalidAuthorityDecision('permission_denied');
  }
  let sourceShareExpiresAt: number | undefined;
  if (grant.accessOrigin === 'server-member') {
    if (shareTarget.kind !== 'server') {
      deleteGrantByHash(tokenHash);
      return invalidAuthorityDecision('permission_denied');
    }
    const role = await resolveServerMembershipRole(db, shareTarget.serverId, grant.actorUserId);
    if (role !== 'admin' && role !== 'member') {
      deleteGrantByHash(tokenHash);
      return invalidAuthorityDecision('permission_denied');
    }
  } else {
    const coverage = await resolveEffectiveShareCoverage(db, {
      userId: grant.actorUserId,
      target: shareTarget,
      now,
    });
    if (!coverage || coverage.effectiveRole !== 'participant') {
      deleteGrantByHash(tokenHash);
      return invalidAuthorityDecision('permission_denied');
    }
    sourceShareExpiresAt = parseFiniteExpiryMs(coverage.nextCoverageRecheckAt);
  }
  if (!confirmAndSlideLocalGrantRecord(tokenHash, grant, now)) {
    return invalidAuthorityDecision('turn_authority_invalidated');
  }
  const decision: SharedMachineAuthorityDecision = {
    kind: 'participant',
    actorUserId: grant.actorUserId,
    sessionName: grant.sessionName,
    rootSessionName: grant.rootSessionName,
    projectName: grant.projectName,
    shareTarget,
    actionId: grant.actionId,
    tokenHash: grant.tokenHash,
    grantCreatedAt: grant.createdAt,
  };
  if (sourceShareExpiresAt !== undefined) {
    sourceShareExpiryForDecision.set(decision, sourceShareExpiresAt);
  }
  return decision;
}

interface DetailedOperationalUser {
  userId: string;
  delegatedActorUserId?: string;
  authorityKind: 'absent' | 'owner' | 'participant';
  tokenHash?: string;
  grantCreatedAt?: number;
}

type DetailedOperationalResolution =
  | { ok: true; user: DetailedOperationalUser }
  | { ok: false; invalidReason: SharedMachineAuthorityInvalidReason };

async function resolveMachineOperationalUserDetailed(
  db: Database,
  input: {
    token: string | undefined;
    signingKey: string;
    authenticatedSourceServerId: string;
    sourceOwnerUserId: string;
    now: number;
  },
): Promise<DetailedOperationalResolution> {
  const delegated = await resolveSharedMachineAuthority(db, input);
  if (delegated.kind === 'invalid') {
    return { ok: false, invalidReason: invalidReasonForDecision.get(delegated) ?? 'turn_authority_invalidated' };
  }
  if (delegated.kind === 'participant') {
    const user: DetailedOperationalUser = {
      userId: input.sourceOwnerUserId,
      delegatedActorUserId: delegated.actorUserId,
      authorityKind: 'participant',
      tokenHash: delegated.tokenHash,
      grantCreatedAt: delegated.grantCreatedAt,
    };
    const sourceShareExpiresAt = sourceShareExpiryForDecision.get(delegated);
    if (sourceShareExpiresAt !== undefined) {
      sourceShareExpiryForUser.set(user, sourceShareExpiresAt);
    }
    return { ok: true, user };
  }
  if (delegated.kind === 'owner') {
    return {
      ok: true,
      user: {
        userId: input.sourceOwnerUserId,
        authorityKind: 'owner',
        tokenHash: delegated.tokenHash,
        grantCreatedAt: delegated.grantCreatedAt,
      },
    };
  }
  return { ok: true, user: { userId: input.sourceOwnerUserId, authorityKind: 'absent' } };
}

export async function resolveMachineOperationalUserWithReason(
  db: Database,
  input: {
    token: string | undefined;
    signingKey: string;
    authenticatedSourceServerId: string;
    sourceOwnerUserId: string;
    now: number;
  },
): Promise<
  | { ok: true; user: { userId: string; delegatedActorUserId?: string; authorityKind: 'absent' | 'owner' | 'participant' } }
  | { ok: false; invalidReason: SharedMachineAuthorityInvalidReason }
> {
  const detailed = await resolveMachineOperationalUserDetailed(db, input);
  if (!detailed.ok) return detailed;
  return {
    ok: true,
    user: {
      userId: detailed.user.userId,
      ...(detailed.user.delegatedActorUserId ? { delegatedActorUserId: detailed.user.delegatedActorUserId } : {}),
      authorityKind: detailed.user.authorityKind,
    },
  };
}

export async function resolveMachineOperationalUser(
  db: Database,
  input: {
    token: string | undefined;
    signingKey: string;
    authenticatedSourceServerId: string;
    sourceOwnerUserId: string;
    now: number;
  },
): Promise<{ userId: string; delegatedActorUserId?: string; authorityKind: 'absent' | 'owner' | 'participant' } | null> {
  const detailed = await resolveMachineOperationalUserWithReason(db, input);
  return detailed.ok ? detailed.user : null;
}

/**
 * A shared-session turn runs on the owner's daemon with the owner's agent, but
 * a session share grants no machine access. The participant must hold their OWN
 * Owner/Participant access to the exact target (a machine share or a group
 * membership), read live from the DB. Source ownership authenticates the session,
 * not the target fleet. An
 * owner turn has no delegated actor and is unchanged.
 */
/** Current operable actor rows, not just visibility IDs: callers must not substitute the source owner's grants. */
export async function listActorOperableMachineAccess(
  db: Database,
  delegatedActorUserId: string,
  now: number,
  limit: number,
  sourceServerId?: string,
  options?: { includeLeaseCandidates?: boolean; statusOnlineOnly?: boolean; afterServerId?: string },
) {
  const rows = await listAccessibleControlledMachines(
    db,
    delegatedActorUserId,
    now,
    limit,
    true,
    {
      ...(sourceServerId ? { excludePrivateOnSourceServerId: sourceServerId } : {}),
      includeLeaseCandidates: options?.includeLeaseCandidates,
      statusOnlineOnly: options?.statusOnlineOnly,
      afterServerId: options?.afterServerId,
    },
  );
  return new Map(rows.filter((row) => canOperateControlledMachine(row.access_role)).map((row) => [row.id, row]));
}

/**
 * Single action-admission boundary for daemon-originated controlled-device
 * operations. The signed shared-turn context is verified against its exact
 * source session/project and live participant grant, then the exact target is
 * resolved as the actual actor's current controlled device (the source owner
 * only for a non-delegated turn). A
 * present but invalid delegated context never falls back to owner authority,
 * and a valid one never widens a participant beyond what they were given.
 *
 * Operating is not executing: the ACTION decides (shared/machine-access-policy.ts). An execute-class action additionally needs the node's
 * exec switch and the current ACTOR's device ownership or explicit execute grant. Only exec_remote additionally refuses participant turns. The action is a
 * REQUIRED argument, so a new call site cannot admit "something" without saying what.
 */
export interface MachineActionAdmissionInput {
  token: string | undefined;
  signingKey: string;
  authenticatedSourceServerId: string;
  sourceOwnerUserId: string;
  targetServerId: string;
  action: MachineAction;
  now: number;
}

export type MachineActionAdmission =
  | {
      ok: true;
      target: ControlledMachineOperatorAccessRow;
      delegatedActorUserId?: string;
      cliControlBypassRateLimit?: boolean;
    }
  | {
      ok: false;
      reason: MachineDenialReason;
      /** What the actor was, for the audit. Null when nothing could be resolved. */
      accessSource: string | null;
      delegatedActorUserId?: string;
    };

export async function admitMachineActionFresh(
  db: Database,
  input: MachineActionAdmissionInput,
): Promise<MachineActionAdmission> {
  return admitMachineActionInternal(db, input, true);
}

/**
 * Positive-cache-enabled admission lookup.
 * ONLY for callers that verify the returned DB epoch against an authoritative barrier
 * (such as `machine-exec.ts` inside `machine_exec_audit` `INSERT ... RETURNING`).
 */
export async function admitMachineActionCached(
  db: Database,
  input: MachineActionAdmissionInput,
): Promise<MachineActionAdmission> {
  return admitMachineActionInternal(db, input, false);
}

/** Default authoritative (cache-bypassing) admission lookup for callers without an intent epoch barrier. */
export async function admitMachineAction(
  db: Database,
  input: MachineActionAdmissionInput,
): Promise<MachineActionAdmission> {
  return admitMachineActionInternal(db, input, true);
}

async function admitMachineActionInternal(
  db: Database,
  input: MachineActionAdmissionInput,
  bypassCache: boolean,
): Promise<MachineActionAdmission> {
  let activeGrant: TurnAuthorityGrantRecord | undefined;
  let cacheKey: string;
  let initialUserIds: string[];
  if (input.token) {
    const tokenHash = sha256Hex(input.token);
    const grant = getGrantStore().grantsByHash.get(tokenHash);
    if (!grant || grant.serverId !== input.authenticatedSourceServerId) {
      return {
        ok: false,
        reason: MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED,
        accessSource: null,
      };
    }
    if (grant.expiresAt !== null && grant.expiresAt <= input.now) {
      deleteGrantByHash(tokenHash);
      return {
        ok: false,
        reason: MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED,
        accessSource: null,
      };
    }
    if (grant.kind === 'owner' && input.sourceOwnerUserId && grant.actorUserId !== input.sourceOwnerUserId) {
      return {
        ok: false,
        reason: MACHINE_DENIAL_REASON.NO_ACCESS,
        accessSource: null,
      };
    }
    activeGrant = grant;
    cacheKey = `${input.authenticatedSourceServerId}\u0000${input.sourceOwnerUserId}\u0000${grant.actorUserId}\u0000${grant.kind}\u0000${grant.tokenHash}\u0000${grant.createdAt}\u0000${input.targetServerId}\u0000${input.action}`;
    initialUserIds = [input.sourceOwnerUserId, grant.actorUserId];
  } else {
    cacheKey = `${input.authenticatedSourceServerId}\u0000${input.sourceOwnerUserId}\u0000${input.sourceOwnerUserId}\u0000absent\u0000${input.targetServerId}\u0000${input.action}`;
    initialUserIds = [input.sourceOwnerUserId];
  }

  const pluginRef = getLoadedEnterpriseServerPlugin() ?? null;
  let computedCacheExpiresAt: number | undefined;
  let computedAuthExpiresAt: number | undefined;
  let computedTags: {
    serverIds: string[];
    userIds: string[];
    teamIds: string[];
    userIdsKnown: true;
    teamIdsKnown: true;
    flushOnTeamChange: boolean;
  } | undefined;

  const loadAdmission = async (): Promise<MachineActionAdmission> => {
    const operationalResolution = await resolveMachineOperationalUserDetailed(db, input);
    // An invalid / expired / foreign turn authority never falls back to the owner.
    if (!operationalResolution.ok) {
      return {
        ok: false,
        reason: operationalResolution.invalidReason === 'turn_authority_invalidated'
          ? MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED
          : MACHINE_DENIAL_REASON.NO_ACCESS,
        accessSource: null,
      };
    }
    const operational = operationalResolution.user;
    const delegatedActorUserId = operational.delegatedActorUserId;
    const deny = (reason: MachineDenialReason, accessSource: string | null): MachineActionAdmission => ({
      ok: false, reason, accessSource, ...(delegatedActorUserId ? { delegatedActorUserId } : {}),
    });
    const sourceShareExpiresAt = sourceShareExpiryForUser.get(operational);

    const recordPositiveMeta = (
      target: ControlledMachineOperatorAccessRow,
      opts?: { cliAuthorizedTeamIds?: readonly string[]; flushOnTeamChange?: boolean },
    ) => {
      // Real authorization expiry (NEVER includes cache TTL — absent for permanent owner/group authority).
      const realExpiryCandidates: number[] = [];
      if (sourceShareExpiresAt !== undefined) realExpiryCandidates.push(sourceShareExpiresAt);
      const targetExpiresAt = parseFiniteExpiryMs(target.access_expires_at);
      if (targetExpiresAt !== undefined) realExpiryCandidates.push(targetExpiresAt);
      if (activeGrant && activeGrant.kind === 'participant' && activeGrant.expiresAt !== null) {
        realExpiryCandidates.push(activeGrant.expiresAt);
      }
      computedAuthExpiresAt = realExpiryCandidates.length > 0 ? Math.min(...realExpiryCandidates) : undefined;
      // Cache freshness upper bound (caps positive cache entry lifetime at TTL and real expiry).
      computedCacheExpiresAt = computedAuthExpiresAt !== undefined
        ? Math.min(input.now + MACHINE_ACTION_ADMISSION_CACHE_TTL_MS, computedAuthExpiresAt)
        : input.now + MACHINE_ACTION_ADMISSION_CACHE_TTL_MS;

      const serverIds = new Set<string>([input.targetServerId, target.id]);
      if (input.authenticatedSourceServerId) serverIds.add(input.authenticatedSourceServerId);
      if (target.host_server_id) serverIds.add(target.host_server_id);
      const userIds = new Set<string>([input.sourceOwnerUserId, target.user_id]);
      if (delegatedActorUserId) userIds.add(delegatedActorUserId);
      const teamIds = new Set<string>(Array.isArray(target.team_ids) ? target.team_ids : []);
      if (opts?.cliAuthorizedTeamIds) {
        for (const id of opts.cliAuthorizedTeamIds) teamIds.add(id);
      }
      computedTags = {
        serverIds: [...serverIds],
        userIds: [...userIds],
        teamIds: [...teamIds],
        userIdsKnown: true,
        teamIdsKnown: true,
        flushOnTeamChange: opts?.flushOnTeamChange === true,
      };
    };

    // Inside a barrier-protected admission cold load (`!bypassCache`), reuse the source-scoped
    // `hostCliPolicy` cache ONLY when its recorded DB epoch matches the freshly read CLI scope epoch.
    // Bypass / authoritative-recheck / participant / invalid calls stay strictly fresh with zero wasted epoch reads.
    let cliPolicy: Awaited<ReturnType<typeof resolveHostCliControlPolicyFresh>>;
    if (!input.authenticatedSourceServerId) {
      cliPolicy = { enabled: false as const };
    } else if (!bypassCache && (operational.authorityKind === 'absent' || operational.authorityKind === 'owner')) {
      const cliScopeKeys = scopeKeysForAdmissionCheck({
        sourceServerId: input.authenticatedSourceServerId,
        userId: operational.userId,
      });
      const cliDbEpoch = await readDbAdmissionEpoch(db, cliScopeKeys);
      cliPolicy = await resolveHostCliControlPolicyForAdmission(db, {
        sourceServerId: input.authenticatedSourceServerId,
        sourceOwnerUserId: operational.userId,
        authorityKind: operational.authorityKind,
        now: input.now,
      }, cliDbEpoch);
    } else {
      cliPolicy = await resolveHostCliControlPolicyFresh(db, {
        sourceServerId: input.authenticatedSourceServerId,
        sourceOwnerUserId: operational.userId,
        authorityKind: operational.authorityKind,
        now: input.now,
      });
    }
    if (cliPolicy.enabled) {
      const target = await resolveHostCliControlledMachineOperatorAccess(
        db,
        cliPolicy,
        input.targetServerId,
      );
      if (!target) return deny(MACHINE_DENIAL_REASON.NO_ACCESS, null);
      const decision = evaluateMachineAction({
        accessRole: target.access_role,
        accessSource: target.access_source,
        execGranted: target.exec_granted === true,
        execEnabled: target.exec_enabled === true,
        participantTurn: false,
      }, input.action);
      if (!decision.allowed) return deny(decision.reason, target.access_source);
      if (operational.authorityKind !== 'absent' && operational.tokenHash && operational.grantCreatedAt !== undefined) {
        const stillLive = reconfirmLocalTurnAuthorityGrantLiveness({
          tokenHash: operational.tokenHash,
          serverId: input.authenticatedSourceServerId,
          expectedCreatedAt: operational.grantCreatedAt,
          now: input.now,
        });
        if (!stillLive) return deny(MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED, null);
      }
      recordPositiveMeta(target, {
        cliAuthorizedTeamIds: cliPolicy.authorizedTeamIds,
        flushOnTeamChange: cliPolicy.mode === 'own_solo' || cliPolicy.authorizedTeamIds.length === 0,
      });
      const result: Extract<MachineActionAdmission, { ok: true }> = {
        ok: true,
        target,
        cliControlBypassRateLimit: true,
      };
      if (computedCacheExpiresAt !== undefined) recordAdmissionExpiry(result, computedCacheExpiresAt);
      if (computedAuthExpiresAt !== undefined) recordAdmissionAuthExpiry(result, computedAuthExpiresAt);
      return result;
    }
    // A shared or group-contributed source host must never use absent-header owner credentials
    // to operate/execute against other devices or without explicit per-turn owner or participant authority.
    if (
      operational.authorityKind === 'absent'
      && input.authenticatedSourceServerId
      && await isSharedOrContributedServer(db, input.authenticatedSourceServerId, input.now)
    ) {
      return { ok: false, reason: MACHINE_DENIAL_REASON.NO_ACCESS, accessSource: null };
    }
    // Source session/project authority has already been verified. Resolve the
    // actor's own target, never an intersection with the source owner's fleet.
    const actingUserId = delegatedActorUserId ?? operational.userId;
    const target = await resolveControlledMachineOperatorAccess(
      db, actingUserId, input.targetServerId, input.now,
    );
    if (!target) return deny(MACHINE_DENIAL_REASON.NO_ACCESS, null);
    if (
      input.authenticatedSourceServerId
      && await isPrivateDeviceBlockedForActorOnSource(db, {
        sourceServerId: input.authenticatedSourceServerId,
        actingUserId,
        targetServerId: target.id,
        targetOwnerUserId: target.user_id,
        now: input.now,
      })
    ) {
      return deny(MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST, target.access_source);
    }
    const decision = evaluateMachineAction({
      accessRole: target.access_role,
      accessSource: target.access_source,
      execGranted: target.exec_granted === true,
      execEnabled: target.exec_enabled === true,
      participantTurn: Boolean(delegatedActorUserId),
    }, input.action);
    if (!decision.allowed) return deny(decision.reason, target.access_source);
    if (operational.authorityKind !== 'absent' && operational.tokenHash && operational.grantCreatedAt !== undefined) {
      const stillLive = reconfirmLocalTurnAuthorityGrantLiveness({
        tokenHash: operational.tokenHash,
        serverId: input.authenticatedSourceServerId,
        expectedCreatedAt: operational.grantCreatedAt,
        now: input.now,
      });
      if (!stillLive) return deny(MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED, null);
    }
    recordPositiveMeta(target);
    const result: Extract<MachineActionAdmission, { ok: true }> = {
      ok: true,
      target,
      ...(delegatedActorUserId ? { delegatedActorUserId } : {}),
    };
    if (computedCacheExpiresAt !== undefined) recordAdmissionExpiry(result, computedCacheExpiresAt);
    if (computedAuthExpiresAt !== undefined) recordAdmissionAuthExpiry(result, computedAuthExpiresAt);
    return result;
  };

  const initialServerIds = input.authenticatedSourceServerId
    ? [input.authenticatedSourceServerId, input.targetServerId]
    : [input.targetServerId];
  const dbEpochScopeKeys = scopeKeysForAdmissionCheck({
    sourceServerId: input.authenticatedSourceServerId,
    targetServerId: input.targetServerId,
    userId: input.sourceOwnerUserId,
    ...(activeGrant?.kind === 'participant' ? { delegatedActorUserId: activeGrant.actorUserId } : {}),
  });
  const lookup = await withSubCacheLookup<CachedMachineActionAdmission, MachineActionAdmission>(
    db,
    'admission',
    cacheKey,
    input.now,
    { serverIds: initialServerIds, userIds: initialUserIds, serverIdsKnown: false, userIdsKnown: false, teamIdsKnown: false },
    loadAdmission,
    {
      bypass: bypassCache,
      dbEpochScopeKeys,
      isValidHit: (cached) => cached.pluginRef === pluginRef && cached.expiresAt > input.now,
      toCache: (res) => {
        if (!res.ok || computedCacheExpiresAt === undefined || !computedTags || computedCacheExpiresAt <= input.now) {
          return null;
        }
        return {
          value: {
            admission: clonePositiveAdmission(res),
            pluginRef,
            expiresAt: computedCacheExpiresAt,
            ...(computedAuthExpiresAt !== undefined ? { authExpiresAt: computedAuthExpiresAt } : {}),
          },
          expiresAt: computedCacheExpiresAt,
          tags: computedTags,
        };
      },
      fromCache: (cached) => {
        const cloned = clonePositiveAdmission(cached.admission);
        recordAdmissionExpiry(cloned, cached.expiresAt);
        if (cached.authExpiresAt !== undefined) recordAdmissionAuthExpiry(cloned, cached.authExpiresAt);
        return cloned;
      },
    },
  );
  const { result, hit, coalesced } = lookup;

  if ((hit || coalesced) && activeGrant) {
    if (!confirmAndSlideLocalGrantRecord(activeGrant.tokenHash, activeGrant, input.now)) {
      return {
        ok: false,
        reason: MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED,
        accessSource: null,
      };
    }
    if (!reconfirmLocalTurnAuthorityGrantLiveness({
      tokenHash: activeGrant.tokenHash,
      serverId: input.authenticatedSourceServerId,
      expectedCreatedAt: activeGrant.createdAt,
      now: input.now,
    })) {
      return {
        ok: false,
        reason: MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED,
        accessSource: null,
      };
    }
  }

  if (result.ok) {
    const out = coalesced ? clonePositiveAdmission(result) : result;
    const cacheExpiry = lookup.cacheExpiresAt ?? (hit || coalesced ? undefined : computedCacheExpiresAt);
    const authExpiry = hit || coalesced ? getAdmissionAuthExpiry(out) : computedAuthExpiresAt;
    const checkNow = Math.max(input.now, Date.now());
    const targetExp = parseFiniteExpiryMs(out.target.access_expires_at);
    // Only reject on REAL authorization expiry (`authExpiry` / `target.access_expires_at`),
    // NEVER on the 5s cache TTL (`cacheExpiry`) — a slow valid DB query must remain allowed!
    if ((authExpiry !== undefined && authExpiry <= checkNow) || (targetExp !== undefined && targetExp <= checkNow)) {
      return {
        ok: false,
        reason: MACHINE_DENIAL_REASON.NO_ACCESS,
        accessSource: out.target.access_source,
        ...(out.delegatedActorUserId ? { delegatedActorUserId: out.delegatedActorUserId } : {}),
      };
    }
    if (cacheExpiry !== undefined) recordAdmissionExpiry(out, cacheExpiry);
    if (authExpiry !== undefined) recordAdmissionAuthExpiry(out, authExpiry);
    recordAdmissionDbEpoch(out, lookup.dbEpoch);
    return out;
  }
  return result;
}

/** The pre-split shape for callers that only need the target: null = refused. The action is required. */
export async function resolveMachineOperationalAccess(
  db: Database,
  input: MachineActionAdmissionInput,
): Promise<{
  target: ControlledMachineOperatorAccessRow;
  delegatedActorUserId?: string;
} | null> {
  const admission = await admitMachineAction(db, input);
  if (!admission.ok) return null;
  return {
    target: admission.target,
    ...(admission.delegatedActorUserId ? { delegatedActorUserId: admission.delegatedActorUserId } : {}),
  };
}
