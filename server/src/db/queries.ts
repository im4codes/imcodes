import { createHash } from 'node:crypto';
import { parseSyncedPreference } from '../../../shared/synced-preference.js';
import { USER_STATUS, type UserStatus } from '../../../shared/user-status.js';
import { ANONYMOUS_USER_ID } from '../../../shared/anonymous-qr-auth.js';
import {
  DEFAULT_NEW_USER_NON_DEVELOPER_MODE_PREF,
  NON_DEVELOPER_MODE_PREF_KEY,
} from '../../../shared/non-developer-mode.js';
import type { Database } from './client.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';
import type { ContextModelConfig } from '../../../shared/context-types.js';
import type {
  ShareAuthorizationSnapshot,
  SharedActorEnvelope,
  ShareTarget,
} from '../../../shared/tab-sharing.js';
import { EXECUTION_CLONE_KIND } from '../../../shared/execution-clone.js';
import { MACHINE_PRESENCE_STALENESS_MS, NODE_ROLE, type NodeRole } from '../../../shared/remote-exec.js';
import {
  shouldReplaceActiveQuotaSnapshot,
  type ProviderQuotaMeta,
} from '../../../shared/provider-quota.js';
import { deleteTokenUsageFactsForServer, deleteTokenUsageFactsForUser } from './token-usage-queries.js';
import { preserveWorkReportServerNamesTx } from '../work-reports/server-counts.js';
import { insertControlledServerWithNodeId } from '../services/controlled-node-identity.js';
import { revokeAllGuestLinksForOwnerTx } from '../services/remote-desktop-guest-links.js';
import { nextSessionValidAfter } from '../security/user-status.js';
import { publishAccountRevocationTx } from '../ws/account-watch.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamIds,
} from '../security/effective-team-membership.js';

// ── Types ─────────────────────────────────────────────────────────────────

export interface DbUser {
  id: string;
  created_at: number;
  username: string | null;
  password_hash: string | null;
  display_name: string | null;
  email?: string | null;
  email_verified_at?: number | null;
  password_must_change: boolean | null;
  is_admin: boolean;
  status: UserStatus;
}

export interface DbPlatformIdentity {
  id: string;
  user_id: string;
  platform: string;
  platform_user_id: string;
  created_at: number;
}

export interface DbServer {
  id: string;
  node_id?: string | null;
  user_id: string;
  team_id: string | null;
  name: string;
  token_hash: string;
  last_heartbeat_at: number | null;
  last_online_at: number | null;
  last_offline_at: number | null;
  status: string;
  daemon_version: string | null;
  shared_context_runtime_config?: Record<string, unknown> | string | null;
  bound_with_key_id: string | null;
  created_at: number;
  /** Missing/null is a legacy full daemon; only the explicit controlled role is passive. */
  node_role?: NodeRole | null;
  /**
   * Set by the owner kill-switch. `SELECT *` has always returned this column,
   * but it was absent from the type, so a caller could not check what it could
   * not see — which is how daemon-token routes silently kept honouring revoked
   * credentials.
   */
  revoked_at?: number | null;
  cli_control_enabled?: boolean;
  cli_control_auto_unlock_enabled?: boolean;
  cli_control_team_ids?: string[] | null;
  cli_control_runtime_status?: string | null;
  remark?: string | null;
}

export interface DbChannelBinding {
  id: string;
  server_id: string;
  platform: string;
  channel_id: string;
  binding_type: string;
  target: string;
  bot_id: string | null;
  created_at: number;
}

export interface DbCronJob {
  id: string;
  server_id: string;
  user_id: string;
  name: string;
  cron_expr: string;
  action: string;
  project_name: string | null;
  target_role: string;
  target_session_name: string | null;
  timezone: string | null;
  status: string;
  last_run_at: number | null;
  next_run_at: number | null;
  expires_at: number | null;
  completion_policy: string;
  created_at: number;
  updated_at: number | null;
  creator_user_id?: string | null;
  creator_name?: string | null;
  creator_is_shared?: boolean | null;
  has_pending_delivery?: boolean | null;
  pending_delivery_status?: string | null;
}

export interface DbSession {
  id: string;
  server_id: string;
  name: string;
  project_name: string;
  role: string;
  agent_type: string;
  agent_version: string | null;
  project_dir: string;
  state: string;
  label: string | null;
  runtime_type: string | null;
  provider_id: string | null;
  provider_session_id: string | null;
  description: string | null;
  requested_model: string | null;
  active_model: string | null;
  effort: string | null;
  service_tier: string | null;
  transport_config: Record<string, unknown> | string | null;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: ProviderQuotaMeta | string | null;
  quota_updated_at?: number | string | null;
  quota_switch_version?: number | string | null;
  created_at: number;
  updated_at: number;
}

export interface QuickData {
  history: string[];
  sessionHistory?: Record<string, string[]>;
  historyTimestamps?: Record<string, number>;
  sessionHistoryTimestamps?: Record<string, Record<string, number>>;
  commands: string[];
  phrases: string[];
}

export const SESSION_TEXT_TAIL_CACHE_LIMIT = 50;
export const SESSION_TEXT_TAIL_TEXT_MAX_CHARS = 1024;

export interface SessionTextTailCacheItem {
  eventId: string;
  ts: number;
  type: 'user.message' | 'assistant.text';
  text: string;
  source?: string;
  confidence?: string;
}

interface DbSessionTextTailCacheRow {
  server_id: string;
  session_name: string;
  events: SessionTextTailCacheItem[] | string | null;
  latest_ts: number | null;
  updated_at: Date;
}

interface ClassifiedSessionTextTailEvent {
  sessionName: string;
  item: SessionTextTailCacheItem;
}

function normalizeSessionTextTailText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > SESSION_TEXT_TAIL_TEXT_MAX_CHARS
    ? trimmed.slice(0, SESSION_TEXT_TAIL_TEXT_MAX_CHARS)
    : trimmed;
}

function isSessionTextTailType(type: unknown): type is SessionTextTailCacheItem['type'] {
  return type === 'user.message' || type === 'assistant.text';
}

function parseSessionTextTailCacheEvents(
  raw: SessionTextTailCacheItem[] | string | null | undefined,
): SessionTextTailCacheItem[] {
  let parsed: unknown = raw;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const items: SessionTextTailCacheItem[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') return [];
    const row = entry as Record<string, unknown>;
    if (
      typeof row.eventId !== 'string'
      || typeof row.ts !== 'number'
      || !isSessionTextTailType(row.type)
      || typeof row.text !== 'string'
    ) {
      return [];
    }
    const text = normalizeSessionTextTailText(row.text);
    if (!text) return [];
    const item: SessionTextTailCacheItem = {
      eventId: row.eventId,
      ts: row.ts,
      type: row.type,
      text,
    };
    if (typeof row.source === 'string' && row.source.trim()) item.source = row.source.trim();
    if (typeof row.confidence === 'string' && row.confidence.trim()) item.confidence = row.confidence.trim();
    items.push(item);
  }
  return items;
}

export function mergeSessionTextTailCacheItems(
  existing: SessionTextTailCacheItem[],
  incoming: SessionTextTailCacheItem[],
): SessionTextTailCacheItem[] {
  const deduped = new Map<string, SessionTextTailCacheItem>();
  for (const item of existing) deduped.set(item.eventId, item);
  for (const item of incoming) deduped.set(item.eventId, item);
  const merged = [...deduped.values()].sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.eventId.localeCompare(b.eventId);
  });
  return merged.length > SESSION_TEXT_TAIL_CACHE_LIMIT
    ? merged.slice(merged.length - SESSION_TEXT_TAIL_CACHE_LIMIT)
    : merged;
}

export function classifySessionTextTailEvent(rawEvent: Record<string, unknown>): ClassifiedSessionTextTailEvent | null {
  const sessionName = typeof rawEvent.sessionId === 'string' ? rawEvent.sessionId : null;
  const eventId = typeof rawEvent.eventId === 'string' ? rawEvent.eventId : null;
  const ts = typeof rawEvent.ts === 'number' ? rawEvent.ts : null;
  const type = isSessionTextTailType(rawEvent.type) ? rawEvent.type : null;
  const payload = rawEvent.payload && typeof rawEvent.payload === 'object'
    ? rawEvent.payload as Record<string, unknown>
    : null;
  if (!sessionName || !eventId || ts === null || !type || !payload) return null;
  if (type === 'assistant.text' && payload.streaming === true) return null;
  const text = normalizeSessionTextTailText(payload.text);
  if (!text) return null;
  const item: SessionTextTailCacheItem = { eventId, ts, type, text };
  if (typeof rawEvent.source === 'string' && rawEvent.source.trim()) item.source = rawEvent.source.trim();
  if (typeof rawEvent.confidence === 'string' && rawEvent.confidence.trim()) item.confidence = rawEvent.confidence.trim();
  return { sessionName, item };
}

export function collectSessionTextTailCacheItems(
  sessionName: string,
  rawEvents: unknown[],
): SessionTextTailCacheItem[] {
  const items: SessionTextTailCacheItem[] = [];
  for (const raw of rawEvents) {
    if (!raw || typeof raw !== 'object') continue;
    const classified = classifySessionTextTailEvent(raw as Record<string, unknown>);
    if (!classified || classified.sessionName !== sessionName) continue;
    items.push(classified.item);
  }
  return mergeSessionTextTailCacheItems([], items);
}

// ── Users ─────────────────────────────────────────────────────────────────

export async function seedNewUserDefaultPreferences(
  db: Database,
  userId: string,
  now = Date.now(),
): Promise<void> {
  if (!userId || userId === ANONYMOUS_USER_ID) return;
  await db.execute(
    `INSERT INTO user_preferences (user_id, key, value, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, key) DO NOTHING`,
    [
      userId,
      NON_DEVELOPER_MODE_PREF_KEY,
      JSON.stringify(DEFAULT_NEW_USER_NON_DEVELOPER_MODE_PREF),
      now,
    ],
  );
}

export async function createUser(db: Database, id: string): Promise<DbUser> {
  const now = Date.now();
  await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [id, now]);
  await seedNewUserDefaultPreferences(db, id, now);
  return { id, created_at: now, username: null, password_hash: null, display_name: null, password_must_change: null, is_admin: false, status: 'active' };
}

export async function getUserById(db: Database, id: string): Promise<DbUser | null> {
  return db.queryOne<DbUser>('SELECT * FROM users WHERE id = $1', [id]);
}

export async function getUserByUsername(db: Database, username: string): Promise<DbUser | null> {
  return db.queryOne<DbUser>('SELECT * FROM users WHERE username = $1', [username]);
}

export async function getUserByEmail(db: Database, email: string): Promise<DbUser | null> {
  return db.queryOne<DbUser>('SELECT * FROM users WHERE LOWER(email) = $1', [email.trim().toLowerCase()]);
}

export async function getUserByVerifiedEmail(db: Database, email: string): Promise<DbUser | null> {
  return db.queryOne<DbUser>(
    'SELECT * FROM users WHERE LOWER(email) = $1 AND email_verified_at IS NOT NULL',
    [email.trim().toLowerCase()],
  );
}

export async function listAllUsers(db: Database): Promise<DbUser[]> {
  const rows = await db.query<DbUser>('SELECT * FROM users ORDER BY created_at ASC');
  return rows.filter((u) => u.id !== ANONYMOUS_USER_ID);
}

export async function updateUserStatus(db: Database, userId: string, status: UserStatus): Promise<void> {
  if (userId === ANONYMOUS_USER_ID) return;
  await db.execute('UPDATE users SET status = $1 WHERE id = $2', [status, userId]);
}

export interface DisabledUserSessionsEnded {
  apiKeysRevoked: number;
  refreshTokensEnded: number;
  loginNoncesDeleted: number;
  nativeRemoteDesktopSessionsRevoked: number;
  cronJobsPaused?: number;
  cronExecutionsCancelled?: number;
  guestLinksRevoked?: number;
}

export async function disableUserEndingSessionsTx(
  tx: Database,
  userId: string,
  now: number,
): Promise<DisabledUserSessionsEnded> {
  const lockedUser = await tx.queryOne<{ sessions_valid_after: string | number }>(
    'SELECT sessions_valid_after FROM users WHERE id = $1 FOR UPDATE',
    [userId],
  );
  const prevValidAfter = Number(lockedUser?.sessions_valid_after ?? 0) || 0;
  const nextValidAfter = nextSessionValidAfter(prevValidAfter, now);
  await tx.execute(
    'UPDATE users SET status = $1, sessions_valid_after = GREATEST(sessions_valid_after, $2) WHERE id = $3',
    [USER_STATUS.DISABLED, nextValidAfter, userId],
  );
  const keys = await tx.execute('UPDATE api_keys SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, userId]);
  const refresh = await tx.execute('UPDATE refresh_tokens SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL', [now, userId]);
  const nonces = await tx.execute('DELETE FROM auth_nonces WHERE user_id = $1', [userId]);
  const native = await tx.execute('UPDATE remote_desktop_native_sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [now, userId]);

  let cronJobsPaused = 0;
  let cronExecutionsCancelled = 0;
  const cronJobsReg = await tx.queryOne<{ rel?: string | null }>("SELECT to_regclass('cron_jobs') AS rel");
  if (!cronJobsReg || !('rel' in cronJobsReg) || cronJobsReg.rel !== null) {
    const cronExecReg = await tx.queryOne<{ rel?: string | null }>("SELECT to_regclass('cron_executions') AS rel");
    if (!cronExecReg || !('rel' in cronExecReg) || cronExecReg.rel !== null) {
      const cancelled = await tx.execute(
        `UPDATE cron_executions
            SET status = 'cancelled',
                detail = COALESCE(detail, 'account_disabled')
          WHERE status IN ('pending_dispatch', 'dispatching', 'sending')
            AND job_id IN (SELECT id FROM cron_jobs WHERE user_id = $1)`,
        [userId],
      );
      cronExecutionsCancelled = cancelled.changes;
    }
    const paused = await tx.execute(
      `UPDATE cron_jobs
          SET status = 'paused'
        WHERE user_id = $1 AND status = 'active'`,
      [userId],
    );
    cronJobsPaused = paused.changes;
  }

  const guestRevoked = await revokeAllGuestLinksForOwnerTx(tx, userId, now);

  await publishAccountRevocationTx(tx, userId, 'disable', nextValidAfter);

  return {
    apiKeysRevoked: keys.changes,
    refreshTokensEnded: refresh.changes,
    loginNoncesDeleted: nonces.changes,
    nativeRemoteDesktopSessionsRevoked: native.changes,
    cronJobsPaused,
    cronExecutionsCancelled,
    guestLinksRevoked: guestRevoked.linksRevoked,
  };
}

/**
 * Disable a user AND end everything that would otherwise outlive the status: one transaction, so there is no window in which the
 * account is off but its sessions are not.
 *  - `users.sessions_valid_after` is stamped: login tokens (stateless JWTs) minted before it are refused even after the account is
 *    enabled again;
 *  - API keys are revoked (revoked_at), refresh tokens used up, pending API-key login nonces deleted, native remote-desktop sessions revoked,
 *    owned cron jobs paused / queued executions cancelled, and owned RD guest links revoked.
 * Enabling later restores the STATUS only; none of the above is resurrected. Live sockets are closed by the caller & PG NOTIFY listener.
 */
export async function disableUserEndingSessions(db: Database, userId: string, now: number): Promise<DisabledUserSessionsEnded> {
  return db.transaction((tx) => disableUserEndingSessionsTx(tx, userId, now));
}

export class UserDeleteConflictError extends Error {
  readonly code = 'team_ownership_transfer_required';
  constructor(public readonly teamId: string) {
    super(`Cannot delete user while team ${teamId} has remaining non-active members and no active owner candidate`);
    this.name = 'UserDeleteConflictError';
  }
}

async function revokeControlledNodeEnrollmentsForServersTx(
  tx: Database,
  serverIds: string[],
  now = Date.now(),
): Promise<void> {
  if (serverIds.length === 0) return;
  // ON DELETE SET NULL alone violates the legacy redemption check. Revoke
  // that consumed identity as well: clearing used_at must not rearm its code.
  // Reusable installers and other installations are not removed.
  if (serverIds.length === 1) {
    await tx.execute(
      `UPDATE controlled_node_enrollments_v2
          SET used_at = NULL, redeemed_server_id = NULL, install_id = NULL, node_token_hash = NULL,
              revoked_at = COALESCE(revoked_at, $2)
        WHERE redeemed_server_id = $1`,
      [serverIds[0], now],
    );
    return;
  }
  await tx.execute(
    `UPDATE controlled_node_enrollments_v2
        SET used_at = NULL, redeemed_server_id = NULL, install_id = NULL, node_token_hash = NULL,
            revoked_at = COALESCE(revoked_at, $2)
      WHERE redeemed_server_id = ANY($1::text[])`,
    [serverIds, now],
  );
}

/**
 * Serialize account-deletion transactions so concurrent deletions sharing teams
 * or cross-account API-key bindings cannot interleave `users`/`teams`/`servers`
 * locks or FK checks into AB-BA deadlocks (40P01). Must run before any
 * business row locks in both `admin` and self-delete flows.
 */
export async function acquireAccountDeleteLockTx(tx: Database): Promise<void> {
  await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended('imcodes:account-delete:v1', 0))");
}

export async function deleteUser(db: Database, userId: string): Promise<void> {
  await withTransaction(db, async (tx) => {
    // 0a. Acquire account-delete serializer before ANY business row lock.
    await acquireAccountDeleteLockTx(tx);

    // 0b. Lock root user row and owned/member parent rows in strict deterministic global order
    //     (users -> servers -> platform_bots -> capability_items -> teams) so concurrent FK writers
    //     serialize cleanly and cannot insert orphaned children mid-cleanup or create AB-BA deadlocks.
    await tx.queryOne<{ id: string }>('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const serverRows = await tx.query<{ id: string }>(
      'SELECT id FROM servers WHERE user_id = $1 ORDER BY id ASC FOR UPDATE',
      [userId],
    );
    await tx.query<{ id: string }>(
      'SELECT id FROM platform_bots WHERE user_id = $1 ORDER BY id ASC FOR UPDATE',
      [userId],
    );
    await tx.query<{ id: string }>(
      'SELECT id FROM capability_items WHERE owner_user_id = $1 ORDER BY id ASC FOR UPDATE',
      [userId],
    );
    const lockedTeams = await tx.query<{ id: string; owner_id: string }>(
      `SELECT id, owner_id
         FROM teams
        WHERE owner_id = $1
           OR id IN (SELECT team_id FROM team_members WHERE user_id = $1)
        ORDER BY id ASC
        FOR UPDATE`,
      [userId],
    );

    // 1. Clear server key-binding back-references (both owned servers and external servers bound with deleted user's API keys)
    await tx.execute(
      'UPDATE servers SET bound_with_key_id = NULL WHERE user_id = $1 OR bound_with_key_id IN (SELECT id FROM api_keys WHERE user_id = $1)',
      [userId],
    );

    // 2. Delete server-scoped children in topological order for servers owned by this user
    const serverIds = serverRows.map((r) => r.id);
    if (serverIds.length > 0) {
      await tx.execute('DELETE FROM discussion_rounds WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM discussion_orchestration_runs WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM discussion_comments WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM discussions WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM sub_session_shares WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM session_shares WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM server_shares WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM share_audit_events WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM sub_sessions WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM channel_bindings WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute('DELETE FROM sessions WHERE server_id = ANY($1::text[])', [serverIds]);
      await tx.execute(
        'DELETE FROM cron_executions WHERE job_id IN (SELECT id FROM cron_jobs WHERE server_id = ANY($1::text[]))',
        [serverIds],
      );
      await tx.execute('DELETE FROM cron_jobs WHERE server_id = ANY($1::text[])', [serverIds]);
      for (const sid of serverIds) {
        await deleteTokenUsageFactsForServer(tx, sid);
      }
      await revokeControlledNodeEnrollmentsForServersTx(tx, serverIds);
      await tx.execute('UPDATE servers SET host_server_id = NULL WHERE host_server_id = ANY($1::text[])', [serverIds]);
    }

    // 3. Delete cron jobs & bots owned by this user (including channel bindings referencing owned bots on other servers)
    await tx.execute('DELETE FROM cron_executions WHERE job_id IN (SELECT id FROM cron_jobs WHERE user_id = $1)', [userId]);
    await tx.execute('DELETE FROM cron_jobs WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM channel_bindings WHERE bot_id IN (SELECT id FROM platform_bots WHERE user_id = $1)', [userId]);
    await tx.execute('DELETE FROM platform_bots WHERE user_id = $1', [userId]);

    // 4. Preserve historical server names for any surviving reports before ON DELETE SET NULL clears server_id.
    await preserveWorkReportServerNamesTx(tx, serverIds);
    // Delete owned servers (ON DELETE CASCADE cleans up controlled_nodes, machine_groups, RD, document shares, pins, etc.)
    await tx.execute('DELETE FROM servers WHERE user_id = $1', [userId]);

    // 5. Delete capability tables in topological child-to-parent order (avoids non-cascading FKs to versions/items/operations)
    await tx.execute('DELETE FROM capability_audit_events WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_confirmations WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_evidence WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_operations WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_bindings WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_blob_tokens WHERE owner_user_id = $1', [userId]);
    await tx.execute('UPDATE capability_items SET active_version_id = NULL WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_versions WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_tombstones WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_machine_readiness WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_blobs WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_account_revisions WHERE owner_user_id = $1', [userId]);
    await tx.execute('DELETE FROM capability_items WHERE owner_user_id = $1', [userId]);

    // 6. Delete user-scoped shares and comments created by or targeting this user on surviving servers
    await tx.execute('DELETE FROM sub_session_shares WHERE target_user_id = $1 OR created_by = $1', [userId]);
    await tx.execute('DELETE FROM session_shares WHERE target_user_id = $1 OR created_by = $1', [userId]);
    await tx.execute('DELETE FROM server_shares WHERE target_user_id = $1 OR created_by = $1', [userId]);
    await tx.execute('DELETE FROM discussion_comments WHERE created_by_user_id = $1', [userId]);

    // 7. Transfer owned teams to an active member (preferring owner/admin) or delete solo teams cleanly;
    //    refuse when only non-active members remain so ownership is never handed to a disabled/pending account.
    const ownedTeams = lockedTeams.filter((t) => t.owner_id === userId);
    for (const team of ownedTeams) {
      const otherMembers = await tx.query<{ user_id: string; status: string | null }>(
        `SELECT tm.user_id, u.status
           FROM team_members tm
           LEFT JOIN users u ON u.id = tm.user_id
          WHERE tm.team_id = $1
            AND tm.user_id <> $2
          ORDER BY
            CASE tm.role
              WHEN 'owner' THEN 0
              WHEN 'admin' THEN 1
              ELSE 2
            END ASC,
            tm.joined_at ASC
          FOR UPDATE OF tm`,
        [team.id, userId],
      );
      const activeSuccessor = otherMembers.find((m) => m.status === USER_STATUS.ACTIVE);
      if (activeSuccessor) {
        await tx.execute('UPDATE teams SET owner_id = $1 WHERE id = $2', [activeSuccessor.user_id, team.id]);
        const promoted = await tx.execute(
          "UPDATE team_members SET role = 'owner' WHERE team_id = $1 AND user_id = $2",
          [team.id, activeSuccessor.user_id],
        );
        if ((promoted.changes ?? 0) !== 1) {
          throw new Error(`Expected 1 team_members row promoted to owner for team ${team.id}, got ${promoted.changes ?? 0}`);
        }
      } else if (otherMembers.length > 0) {
        throw new UserDeleteConflictError(team.id);
      } else {
        await tx.execute('UPDATE servers SET team_id = NULL WHERE team_id = $1', [team.id]);
        await tx.execute('DELETE FROM team_invites WHERE team_id = $1', [team.id]);
        await tx.execute('DELETE FROM team_members WHERE team_id = $1', [team.id]);
        await tx.execute('DELETE FROM teams WHERE id = $1', [team.id]);
      }
    }
    await tx.execute('DELETE FROM team_members WHERE user_id = $1', [userId]);

    // 8. Preserve shared/team/audit records by nulling attribution columns explicitly before deleting user
    await tx.execute('UPDATE share_audit_events SET actor_user_id = NULL WHERE actor_user_id = $1', [userId]);
    await tx.execute('UPDATE share_audit_events SET target_user_id = NULL WHERE target_user_id = $1', [userId]);
    await tx.execute('UPDATE discussion_orchestration_runs SET created_by_user_id = NULL WHERE created_by_user_id = $1', [userId]);
    await tx.execute('UPDATE team_invites SET invited_by = NULL WHERE invited_by = $1', [userId]);
    await tx.execute('UPDATE shared_context_workspaces SET created_by = NULL WHERE created_by = $1', [userId]);
    await tx.execute('UPDATE shared_context_repository_aliases SET created_by = NULL WHERE created_by = $1', [userId]);
    await tx.execute('UPDATE shared_project_enrollments SET created_by = NULL WHERE created_by = $1', [userId]);
    await tx.execute('UPDATE shared_project_members SET added_by = NULL WHERE added_by = $1', [userId]);
    await tx.execute('UPDATE shared_scope_policy_overrides SET created_by = NULL WHERE created_by = $1', [userId]);
    await tx.execute('UPDATE shared_context_documents SET created_by = NULL WHERE created_by = $1', [userId]);
    await tx.execute('UPDATE shared_context_document_versions SET created_by = NULL WHERE created_by = $1', [userId]);
    await tx.execute('UPDATE shared_context_document_bindings SET created_by = NULL WHERE created_by = $1', [userId]);

    // 9. Delete direct user credentials, bindings, preferences, usage facts, and audit rows
    await tx.execute('DELETE FROM pending_binds WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM platform_identities WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM api_keys WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM refresh_tokens WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM passkey_credentials WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM passkey_challenges WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM email_verification_codes WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM push_tokens WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM live_activity_tokens WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM push_subscriptions WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM user_preferences WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM user_quick_data WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM idempotency_records WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM port_forward_tunnels WHERE user_id = $1', [userId]);
    await tx.execute('DELETE FROM remote_desktop_guest_bootstraps WHERE actor_user_id = $1 AND redeemed_at IS NULL', [userId]);
    await deleteTokenUsageFactsForUser(tx, userId);
    await tx.execute('DELETE FROM audit_log WHERE user_id = $1', [userId]);

    // 10. Delete user row & notify replicas inside the same transaction
    await tx.execute('DELETE FROM users WHERE id = $1', [userId]);
    await publishAccountRevocationTx(tx, userId, 'delete');
  });
}

export async function countActiveAdmins(db: Database): Promise<number> {
  const row = await db.queryOne<{ cnt: number }>("SELECT COUNT(*) as cnt FROM users WHERE is_admin = TRUE AND status = '" + USER_STATUS.ACTIVE + "'");
  return Number(row?.cnt ?? 0);
}

export async function getSetting(db: Database, key: string): Promise<string | null> {
  const row = await db.queryOne<{ value: string }>('SELECT value FROM settings WHERE key = $1', [key]);
  return row?.value ?? null;
}

export async function setSetting(db: Database, key: string, value: string): Promise<void> {
  await db.execute(
    'INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    [key, value, Date.now()],
  );
}

export async function getAllSettings(db: Database): Promise<Record<string, string>> {
  const rows = await db.query<{ key: string; value: string }>('SELECT key, value FROM settings');
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  return map;
}

// ── Platform identities ───────────────────────────────────────────────────

export async function upsertPlatformIdentity(
  db: Database,
  id: string,
  userId: string,
  platform: string,
  platformUserId: string,
): Promise<void> {
  await db.execute(
    'INSERT INTO platform_identities (id, user_id, platform, platform_user_id, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT(platform, platform_user_id) DO NOTHING',
    [id, userId, platform, platformUserId, Date.now()],
  );
}

export async function getUserByPlatformId(
  db: Database,
  platform: string,
  platformUserId: string,
): Promise<DbUser | null> {
  return db.queryOne<DbUser>(
    'SELECT u.* FROM users u JOIN platform_identities pi ON u.id = pi.user_id WHERE pi.platform = $1 AND pi.platform_user_id = $2',
    [platform, platformUserId],
  );
}

// ── Servers ───────────────────────────────────────────────────────────────

export async function createServer(
  db: Database,
  id: string,
  userId: string,
  name: string,
  tokenHash: string,
  keyId?: string,
  nodeRole: NodeRole = NODE_ROLE.FULL,
): Promise<DbServer> {
  const now = Date.now();
  if (nodeRole === NODE_ROLE.CONTROLLED) {
    await insertControlledServerWithNodeId(db, {
      serverId: id,
      userId,
      tokenHash,
      displayName: name,
      refName: null,
      os: null,
      arch: null,
      hostServerId: null,
      boundWithKeyId: keyId ?? null,
      createdAt: now,
    });
    return { id, user_id: userId, team_id: null, name, token_hash: tokenHash, last_heartbeat_at: null, last_online_at: null, last_offline_at: null, status: 'offline', daemon_version: null, bound_with_key_id: keyId ?? null, created_at: now };
  }
  await db.execute(
    'INSERT INTO servers (id, user_id, name, token_hash, status, created_at, bound_with_key_id, node_role) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [id, userId, name, tokenHash, 'offline', now, keyId ?? null, nodeRole],
  );
  return { id, user_id: userId, team_id: null, name, token_hash: tokenHash, last_heartbeat_at: null, last_online_at: null, last_offline_at: null, status: 'offline', daemon_version: null, bound_with_key_id: keyId ?? null, created_at: now };
}

export async function getServerById(db: Database, id: string): Promise<DbServer | null> {
  return db.queryOne<DbServer>('SELECT * FROM servers WHERE id = $1', [id]);
}

function parseSharedContextRuntimeConfigRow(rawValue: unknown): ContextModelConfig | null {
  if (!rawValue) return null;
  const raw = typeof rawValue === 'string'
    ? JSON.parse(rawValue)
    : rawValue;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const primaryContextBackend = typeof obj.primaryContextBackend === 'string' ? obj.primaryContextBackend.trim() : undefined;
  const primaryContextModel = typeof obj.primaryContextModel === 'string' ? obj.primaryContextModel.trim() : '';
  const primaryContextPreset = typeof obj.primaryContextPreset === 'string' ? obj.primaryContextPreset.trim() : '';
  const backupContextBackend = typeof obj.backupContextBackend === 'string' ? obj.backupContextBackend.trim() : undefined;
  const backupContextModel = typeof obj.backupContextModel === 'string' ? obj.backupContextModel.trim() : '';
  const backupContextPreset = typeof obj.backupContextPreset === 'string' ? obj.backupContextPreset.trim() : '';
  const memoryRecallMinScore = typeof obj.memoryRecallMinScore === 'number' && Number.isFinite(obj.memoryRecallMinScore)
    ? obj.memoryRecallMinScore
    : undefined;
  const rawMemoryScoringWeights = obj.memoryScoringWeights && typeof obj.memoryScoringWeights === 'object'
    ? obj.memoryScoringWeights as Record<string, unknown>
    : undefined;
  const memoryScoringWeights = rawMemoryScoringWeights
    ? {
        similarity: typeof rawMemoryScoringWeights.similarity === 'number' ? rawMemoryScoringWeights.similarity : undefined,
        recency: typeof rawMemoryScoringWeights.recency === 'number' ? rawMemoryScoringWeights.recency : undefined,
        frequency: typeof rawMemoryScoringWeights.frequency === 'number' ? rawMemoryScoringWeights.frequency : undefined,
        project: typeof rawMemoryScoringWeights.project === 'number' ? rawMemoryScoringWeights.project : undefined,
      }
    : undefined;
  const enablePersonalMemorySync = obj.enablePersonalMemorySync !== false;
  if (!primaryContextModel) return null;
  const modelSelectionMode = obj.modelSelectionMode === 'auto' || obj.modelSelectionMode === 'manual'
    ? obj.modelSelectionMode
    : 'manual';
  return {
    modelSelectionMode,
    primaryContextBackend: (primaryContextBackend || undefined) as ContextModelConfig['primaryContextBackend'],
    primaryContextModel,
    primaryContextPreset: primaryContextPreset || undefined,
    backupContextBackend: (backupContextBackend || undefined) as ContextModelConfig['backupContextBackend'],
    backupContextModel: backupContextModel || undefined,
    backupContextPreset: backupContextPreset || undefined,
    memoryRecallMinScore,
    memoryScoringWeights,
    enablePersonalMemorySync,
  };
}

export async function getServerSharedContextRuntimeConfig(
  db: Database,
  serverId: string,
): Promise<ContextModelConfig | null> {
  const row = await db.queryOne<{ shared_context_runtime_config: Record<string, unknown> | string | null }>(
    'SELECT shared_context_runtime_config FROM servers WHERE id = $1',
    [serverId],
  );
  return parseSharedContextRuntimeConfigRow(row?.shared_context_runtime_config);
}

export async function updateServerSharedContextRuntimeConfig(
  db: Database,
  serverId: string,
  userId: string,
  config: ContextModelConfig,
): Promise<boolean> {
  const result = await db.execute(
    `UPDATE servers
        SET shared_context_runtime_config = $1::jsonb
      WHERE id = $2
        AND user_id = $3`,
    [JSON.stringify(config), serverId, userId],
  );
  return result.changes > 0;
}

export async function patchServerSharedContextMemorySettings(
  db: Database,
  serverId: string,
  userId: string,
  defaultBase: ContextModelConfig,
  patch: {
    memoryRecallMinScore?: number;
    memoryScoringWeights?: ContextModelConfig['memoryScoringWeights'];
  },
): Promise<ContextModelConfig | null> {
  const basePayload: ContextModelConfig = {
    ...defaultBase,
    enablePersonalMemorySync: undefined,
  };
  const patchPayload: Record<string, unknown> = {};
  if (patch.memoryRecallMinScore !== undefined) {
    patchPayload.memoryRecallMinScore = patch.memoryRecallMinScore;
  }
  if (patch.memoryScoringWeights !== undefined) {
    patchPayload.memoryScoringWeights = patch.memoryScoringWeights;
  }
  const row = await db.queryOne<{ shared_context_runtime_config: Record<string, unknown> | string | null }>(
    `UPDATE servers
        SET shared_context_runtime_config = (
              CASE
                WHEN shared_context_runtime_config IS NULL
                  OR shared_context_runtime_config = '{}'::jsonb
                  OR NULLIF(BTRIM(COALESCE(shared_context_runtime_config->>'primaryContextModel', '')), '') IS NULL
                THEN $1::jsonb
                ELSE shared_context_runtime_config
              END
            ) || $2::jsonb
      WHERE id = $3
        AND user_id = $4
      RETURNING shared_context_runtime_config`,
    [JSON.stringify(basePayload), JSON.stringify(patchPayload), serverId, userId],
  );
  return parseSharedContextRuntimeConfigRow(row?.shared_context_runtime_config);
}

export async function updateServerHeartbeat(
  db: Database,
  id: string,
  daemonVersion?: string | null,
  controlledCapabilities?: readonly string[],
  runtimeArch?: string | null,
  options?: {
    clearDaemonVersion?: boolean;
    controlledTransitionAuthGeneration?: string | null;
    heartbeatAtMs?: number;
    preserveContinuousOnlineAt?: boolean;
  },
): Promise<boolean> {
  const heartbeatAt = typeof options?.heartbeatAtMs === 'number' && Number.isFinite(options.heartbeatAtMs)
    ? options.heartbeatAtMs
    : Date.now();
  const clearDaemonVersion = options?.clearDaemonVersion === true;
  const preserveContinuousOnlineAt = options?.preserveContinuousOnlineAt === true;
  const staleCutoff = preserveContinuousOnlineAt ? null : heartbeatAt - MACHINE_PRESENCE_STALENESS_MS;
  const hasAuthGenOption = options?.controlledTransitionAuthGeneration !== undefined;
  const normalizedVersion = typeof daemonVersion === 'string' && daemonVersion.trim()
    ? daemonVersion.trim()
    : null;
  const normalizedAuthGen = typeof options?.controlledTransitionAuthGeneration === 'string'
    && options.controlledTransitionAuthGeneration.trim()
    ? options.controlledTransitionAuthGeneration.trim()
    : null;
  const params: unknown[] = [
    heartbeatAt,
    'online',
    normalizedVersion,
    controlledCapabilities !== undefined ? JSON.stringify(controlledCapabilities) : null,
    id,
    controlledCapabilities !== undefined ? runtimeArch ?? null : null,
    staleCutoff,
    ...(hasAuthGenOption ? [normalizedAuthGen] : []),
  ];
  // All assignment expressions read the old row. A fresh heartbeat keeps
  // the start of the current online period; a gap at the presence boundary
  // starts a new period, even if the slower offline cron has not run yet.
  // COALESCE keeps metadata from older peers, and the existing heartbeat
  // guard prevents a delayed older-pod write from replacing newer state.
  // When `clearDaemonVersion` is set (authoritative WS auth), a missing
  // version clears any stale persisted `daemon_version` so older/legacy
  // reconnects are never classified as already upgraded.
  const result = await db.execute(
    `UPDATE servers SET last_heartbeat_at = $1, status = $2,
         last_online_at = CASE
           WHEN status IS DISTINCT FROM $2 OR last_online_at IS NULL
             OR ($7::bigint IS NOT NULL AND (last_heartbeat_at IS NULL OR last_heartbeat_at <= $7::bigint))
           THEN $1 ELSE last_online_at END,
         daemon_version = ${clearDaemonVersion ? '$3' : 'COALESCE($3, daemon_version)'},
         ${hasAuthGenOption ? 'controlled_transition_auth_generation = $8,' : ''}
         controlled_capabilities = COALESCE($4::jsonb, controlled_capabilities),
         arch = COALESCE($6, arch)
       WHERE id = $5 AND (last_heartbeat_at IS NULL OR last_heartbeat_at <= $1)`,
    params,
  );
  return result && typeof result.changes === 'number' ? result.changes > 0 : true;
}

export async function updateServerStatus(db: Database, id: string, status: string, nowMs = Date.now()): Promise<void> {
  await db.execute(
    `UPDATE servers SET status = $1,
         last_offline_at = CASE WHEN $1 = 'offline' AND status = 'online'
           THEN $3 ELSE last_offline_at END,
         last_online_at = CASE WHEN $1 = 'online' AND (status IS DISTINCT FROM 'online' OR last_online_at IS NULL)
           THEN $3 ELSE last_online_at END,
         controlled_transition_auth_generation = CASE WHEN $1 = 'offline'
           THEN NULL ELSE controlled_transition_auth_generation END
       WHERE id = $2`,
    [status, id, nowMs],
  );
}

export async function updateProviderStatus(db: Database, serverId: string, providerId: string, connected: boolean): Promise<void> {
  if (connected) {
    await db.execute(
      `UPDATE servers SET connected_providers = coalesce(connected_providers, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
      [JSON.stringify({ [providerId]: true }), serverId],
    );
  } else {
    await db.execute(
      `UPDATE servers SET connected_providers = coalesce(connected_providers, '{}'::jsonb) - $1 WHERE id = $2`,
      [providerId, serverId],
    );
  }
}

export async function clearProviderStatus(db: Database, serverId: string): Promise<void> {
  await db.execute(`UPDATE servers SET connected_providers = '{}'::jsonb WHERE id = $1`, [serverId]);
}

export async function getProviderStatus(db: Database, serverId: string): Promise<Record<string, boolean>> {
  const row = await db.queryOne<{ connected_providers: Record<string, boolean> | string }>(
    'SELECT connected_providers FROM servers WHERE id = $1',
    [serverId],
  );
  if (!row) return {};
  const val = row.connected_providers;
  if (typeof val === 'string') return JSON.parse(val);
  return val ?? {};
}

export async function updateProviderRemoteSessions(
  db: Database,
  serverId: string,
  providerId: string,
  sessions: unknown[],
): Promise<void> {
  await db.execute(
    `UPDATE servers SET provider_remote_sessions = coalesce(provider_remote_sessions, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
    [JSON.stringify({ [providerId]: sessions }), serverId],
  );
}

export async function getProviderRemoteSessions(
  db: Database,
  serverId: string,
): Promise<Record<string, unknown[]>> {
  const row = await db.queryOne<{ provider_remote_sessions: Record<string, unknown[]> | string }>(
    'SELECT provider_remote_sessions FROM servers WHERE id = $1',
    [serverId],
  );
  if (!row) return {};
  const val = row.provider_remote_sessions;
  if (typeof val === 'string') return JSON.parse(val);
  return val ?? {};
}

export async function updateServerName(db: Database, id: string, userId: string, name: string): Promise<boolean> {
  const result = await db.execute('UPDATE servers SET name = $1 WHERE id = $2 AND user_id = $3', [name, id, userId]);
  return (result.changes ?? 0) > 0;
}

export async function updateServerRemark(db: Database, id: string, userId: string, remark: string | null): Promise<boolean> {
  const result = await db.execute(
    'UPDATE servers SET remark = $1 WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL',
    [remark, id, userId],
  );
  return (result.changes ?? 0) > 0;
}

export async function updateServerToken(db: Database, id: string, userId: string, tokenHash: string, name: string, keyId?: string): Promise<boolean> {
  const result = await db.execute('UPDATE servers SET token_hash = $1, name = $2, bound_with_key_id = $3 WHERE id = $4 AND user_id = $5', [tokenHash, name, keyId ?? null, id, userId]);
  return (result.changes ?? 0) > 0;
}

export async function deleteServer(db: Database, id: string, userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Authorize before touching dependents and serialize deletion/retries with
    // FK writers. A failed cleanup must leave the complete server intact.
    const server = await tx.queryOne<{ id: string }>(
      'SELECT id FROM servers WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, userId],
    );
    if (!server) return false;

    await deleteTokenUsageFactsForServer(tx, id);
    await tx.execute('DELETE FROM cron_jobs WHERE server_id = $1', [id]);
    await tx.execute('DELETE FROM channel_bindings WHERE server_id = $1', [id]);
    await tx.execute('DELETE FROM sessions WHERE server_id = $1', [id]);
    await revokeControlledNodeEnrollmentsForServersTx(tx, [id]);
    await preserveWorkReportServerNamesTx(tx, [id]);
    await tx.execute('UPDATE servers SET host_server_id = NULL WHERE host_server_id = $1', [id]);
    const result = await tx.execute('DELETE FROM servers WHERE id = $1 AND user_id = $2', [id, userId]);
    return result.changes > 0;
  });
}

export async function getServersByUserId(db: Database, userId: string): Promise<DbServer[]> {
  const ownRows = await db.query<DbServer>(
    'SELECT * FROM servers WHERE user_id = $1 ORDER BY created_at DESC',
    [userId],
  );

  // Through group membership, which lives in its own table because a machine
  // can be in several groups. DISTINCT because matching more than one of them
  // must not list the same machine twice.
  let teamRows: DbServer[];
  if (isEffectiveTeamMembershipPluginActive()) {
    const { allTeamIds } = await resolveEffectiveTeamIds(db, userId);
    teamRows = allTeamIds.length > 0
      ? await db.query<DbServer>(
          `SELECT DISTINCT ON (s.id, s.created_at) s.* FROM servers s
           JOIN machine_groups mg ON mg.server_id = s.id
           WHERE mg.team_id = ANY($1::text[]) AND s.user_id != $2
           ORDER BY s.created_at DESC, s.id`,
          [allTeamIds, userId],
        )
      : [];
  } else {
    teamRows = await db.query<DbServer>(
      `SELECT DISTINCT ON (s.id, s.created_at) s.* FROM servers s
       JOIN machine_groups mg ON mg.server_id = s.id
       JOIN team_members tm ON tm.team_id = mg.team_id
       WHERE tm.user_id = $1 AND s.user_id != $2
       ORDER BY s.created_at DESC, s.id`,
      [userId, userId],
    );
  }

  const seen = new Set<string>();
  const servers: DbServer[] = [];
  for (const s of [...ownRows, ...teamRows]) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      servers.push(s);
    }
  }
  return servers;
}

/** General server-navigation surfaces must never expose passive controlled nodes. */
export async function getFullServersByUserId(db: Database, userId: string): Promise<DbServer[]> {
  const servers = await getServersByUserId(db, userId);
  return servers.filter((server) => server.node_role !== NODE_ROLE.CONTROLLED);
}

// ── Channel bindings ──────────────────────────────────────────────────────

/** Owner of a chat-platform bot, or null when no such bot exists. */
export async function getPlatformBotOwnerId(db: Database, botId: string): Promise<string | null> {
  const row = await db.queryOne<{ user_id: string }>('SELECT user_id FROM platform_bots WHERE id = $1', [botId]);
  return row?.user_id ?? null;
}

export async function upsertChannelBinding(
  db: Database,
  id: string,
  serverId: string,
  platform: string,
  channelId: string,
  bindingType: string,
  target: string,
  botId: string,
): Promise<void> {
  await db.execute(
    'INSERT INTO channel_bindings (id, server_id, platform, channel_id, binding_type, target, bot_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT(platform, channel_id, bot_id) DO UPDATE SET binding_type = excluded.binding_type, target = excluded.target, server_id = excluded.server_id',
    [id, serverId, platform, channelId, bindingType, target, botId, Date.now()],
  );
}

export async function getChannelBinding(
  db: Database,
  platform: string,
  channelId: string,
  serverId: string,
): Promise<DbChannelBinding | null> {
  return db.queryOne<DbChannelBinding>(
    'SELECT * FROM channel_bindings WHERE platform = $1 AND channel_id = $2 AND server_id = $3',
    [platform, channelId, serverId],
  );
}

export async function findChannelBindingByPlatformChannel(
  db: Database,
  platform: string,
  channelId: string,
  botId: string,
): Promise<DbChannelBinding | null> {
  return db.queryOne<DbChannelBinding>(
    'SELECT * FROM channel_bindings WHERE platform = $1 AND channel_id = $2 AND bot_id = $3',
    [platform, channelId, botId],
  );
}

// ── Sessions ──────────────────────────────────────────────────────────────

export async function getDbSessionsByServer(db: Database, serverId: string): Promise<DbSession[]> {
  return db.query<DbSession>(
    'SELECT * FROM sessions WHERE server_id = $1 ORDER BY created_at ASC',
    [serverId],
  );
}

export async function getDbSessionByName(db: Database, serverId: string, name: string): Promise<DbSession | null> {
  return db.queryOne<DbSession>(
    'SELECT * FROM sessions WHERE server_id = $1 AND name = $2',
    [serverId, name],
  );
}

export interface SessionRowUpdateResult {
  updated: boolean;
  transportConfigVersion?: number;
}

function parseCommittedRowVersion(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export async function upsertDbSession(
  db: Database,
  id: string,
  serverId: string,
  name: string,
  projectName: string,
  role: string,
  agentType: string,
  projectDir: string,
  state: string,
  label?: string | null,
  agentVersion?: string | null,
  runtimeType?: string | null,
  providerId?: string | null,
  providerSessionId?: string | null,
  description?: string | null,
  requestedModel?: string | null,
  activeModel?: string | null,
  effort?: string | null,
  transportConfig?: Record<string, unknown> | null,
  serviceTier?: string | null,
): Promise<void> {
  const now = Date.now();
  await db.execute(
    `INSERT INTO sessions (id, server_id, name, project_name, role, agent_type, agent_version, project_dir, state, label, runtime_type, provider_id, provider_session_id, description, requested_model, active_model, effort, transport_config, service_tier, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21)
     ON CONFLICT(server_id, name) DO UPDATE SET
       role = excluded.role,
       agent_type = excluded.agent_type,
       agent_version = excluded.agent_version,
       project_dir = excluded.project_dir,
       state = excluded.state,
       label = COALESCE(excluded.label, sessions.label),
       runtime_type = excluded.runtime_type,
       provider_id = excluded.provider_id,
       provider_session_id = excluded.provider_session_id,
       description = excluded.description,
       requested_model = excluded.requested_model,
       active_model = excluded.active_model,
       effort = excluded.effort,
       transport_config = excluded.transport_config,
       service_tier = excluded.service_tier,
       quota_label = CASE WHEN sessions.agent_type IS DISTINCT FROM excluded.agent_type THEN NULL ELSE sessions.quota_label END,
       quota_usage_label = CASE WHEN sessions.agent_type IS DISTINCT FROM excluded.agent_type THEN NULL ELSE sessions.quota_usage_label END,
       quota_meta = CASE WHEN sessions.agent_type IS DISTINCT FROM excluded.agent_type THEN NULL ELSE sessions.quota_meta END,
       quota_updated_at = CASE WHEN sessions.agent_type IS DISTINCT FROM excluded.agent_type THEN GREATEST(COALESCE(sessions.quota_updated_at, 0), excluded.updated_at) ELSE sessions.quota_updated_at END,
       quota_switch_version = CASE WHEN sessions.agent_type IS DISTINCT FROM excluded.agent_type THEN GREATEST(COALESCE(sessions.quota_updated_at, 0), excluded.updated_at) ELSE sessions.quota_switch_version END,
       updated_at = GREATEST(COALESCE(sessions.updated_at, 0) + 1, excluded.updated_at)`,
    [
      id,
      serverId,
      name,
      projectName,
      role,
      agentType,
      agentVersion ?? null,
      projectDir,
      state,
      label ?? null,
      runtimeType ?? null,
      providerId ?? null,
      providerSessionId ?? null,
      description ?? null,
      requestedModel ?? null,
      activeModel ?? null,
      effort ?? null,
      JSON.stringify(transportConfig ?? {}),
      serviceTier ?? null,
      now,
      now,
    ],
  );
}

export async function deleteDbSession(db: Database, serverId: string, name: string): Promise<void> {
  await db.execute('DELETE FROM sessions WHERE server_id = $1 AND name = $2', [serverId, name]);
  await invalidateMachineAdmissionCacheAndNotify(db, { serverId, reason: 'session_binding_changed' });
}

export async function updateSessionLabel(db: Database, serverId: string, name: string, label: string | null): Promise<{ updated: boolean }> {
  const res = await db.execute(
    'UPDATE sessions SET label = $1, updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $2) WHERE server_id = $3 AND name = $4',
    [label, Date.now(), serverId, name],
  );
  return { updated: (res?.changes ?? 0) > 0 };
}

export async function updateProjectName(db: Database, serverId: string, sessionName: string, projectName: string): Promise<void> {
  await db.execute(
    'UPDATE sessions SET project_name = $1, updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $2) WHERE server_id = $3 AND name = $4',
    [projectName, Date.now(), serverId, sessionName],
  );
  await invalidateMachineAdmissionCacheAndNotify(db, { serverId, reason: 'session_binding_changed' });
}

export interface SessionStateUpdateInput {
  name: string;
  state: string;
}

/**
 * Persist changed `sessions.state` rows in one batch using `IS DISTINCT FROM`
 * so unchanged states cause zero writes. Returns the list of session names
 * whose DB state actually changed (or `null` if the DB driver lacks `query`).
 */
export async function updateSessionStatesBatch(
  db: Database,
  serverId: string,
  entries: readonly SessionStateUpdateInput[],
  now = Date.now(),
): Promise<string[] | null> {
  const deduped = new Map<string, string>();
  for (const entry of entries) {
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
    const state = typeof entry?.state === 'string' ? entry.state.trim() : '';
    if (!name || !state) continue;
    deduped.set(name, state);
  }
  if (deduped.size === 0) return [];

  const uniqueEntries = [...deduped.entries()];
  if (uniqueEntries.length === 1) {
    const [name, state] = uniqueEntries[0]!;
    const singleSql = `UPDATE sessions
       SET state = $1,
           updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $2)
     WHERE server_id = $3
       AND name = $4
       AND state IS DISTINCT FROM $1`;
    if (typeof db.query === 'function') {
      const rows = await db.query<{ name?: unknown }>(`${singleSql} RETURNING name`, [state, now, serverId, name]);
      return rows
        .map((row) => (typeof row?.name === 'string' ? row.name : ''))
        .filter(Boolean);
    }
    await db.execute(singleSql, [state, now, serverId, name]);
    return null;
  }

  const tuples: string[] = [];
  const params: unknown[] = [serverId, now];
  for (let i = 0; i < uniqueEntries.length; i += 1) {
    const [name, state] = uniqueEntries[i]!;
    const base = 2 + i * 2;
    tuples.push(`($${base + 1}::text, $${base + 2}::text)`);
    params.push(name, state);
  }
  const batchSql = `UPDATE sessions AS t
     SET state = v.state,
         updated_at = GREATEST(COALESCE(t.updated_at, 0) + 1, $2::bigint)
    FROM (VALUES ${tuples.join(', ')}) AS v(name, state)
   WHERE t.server_id = $1
     AND t.name = v.name
     AND t.state IS DISTINCT FROM v.state`;
  if (typeof db.query === 'function') {
    const rows = await db.query<{ name?: unknown }>(`${batchSql} RETURNING t.name AS name`, params);
    return rows
      .map((row) => (typeof row?.name === 'string' ? row.name : ''))
      .filter(Boolean);
  }
  await db.execute(batchSql, params);
  return null;
}

export async function updateSessionState(
  db: Database,
  serverId: string,
  name: string,
  state: string,
  now = Date.now(),
): Promise<boolean> {
  const changed = await updateSessionStatesBatch(db, serverId, [{ name, state }], now);
  return changed !== null && changed.length > 0;
}

export async function getDbSessionStatesByNames(
  db: Database,
  serverId: string,
  names: readonly string[],
): Promise<Map<string, string> | null> {
  if (typeof db.query !== 'function') return null;
  const uniqueNames = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (uniqueNames.length === 0) return new Map();
  const rows = await db.query<{ name?: unknown; state?: unknown }>(
    'SELECT name, state FROM sessions WHERE server_id = $1 AND name = ANY($2)',
    [serverId, uniqueNames],
  );
  const out = new Map<string, string>();
  for (const row of rows) {
    if (typeof row?.name === 'string' && typeof row?.state === 'string') {
      out.set(row.name, row.state);
    }
  }
  return out;
}

export async function updateSession(
  db: Database,
  serverId: string,
  name: string,
  fields: {
    label?: string | null;
    description?: string | null;
    project_dir?: string | null;
    requested_model?: string | null;
    active_model?: string | null;
    effort?: string | null;
    serviceTier?: string | null;
    transport_config?: Record<string, unknown> | null;
  },
): Promise<SessionRowUpdateResult> {
  const parts: string[] = [];
  const vals: unknown[] = [];
  let idx = 1;
  if ('label' in fields) { parts.push(`label = $${idx++}`); vals.push(fields.label ?? null); }
  if ('description' in fields) { parts.push(`description = $${idx++}`); vals.push(fields.description ?? null); }
  if ('project_dir' in fields) { parts.push(`project_dir = $${idx++}`); vals.push(fields.project_dir ?? null); }
  if ('requested_model' in fields) { parts.push(`requested_model = $${idx++}`); vals.push(fields.requested_model ?? null); }
  if ('active_model' in fields) { parts.push(`active_model = $${idx++}`); vals.push(fields.active_model ?? null); }
  if ('effort' in fields) { parts.push(`effort = $${idx++}`); vals.push(fields.effort ?? null); }
  if ('serviceTier' in fields) { parts.push(`service_tier = $${idx++}`); vals.push(fields.serviceTier ?? null); }
  if ('transport_config' in fields) { parts.push(`transport_config = $${idx++}::jsonb`); vals.push(JSON.stringify(fields.transport_config ?? {})); }
  if (parts.length === 0) return { updated: false };
  parts.push(`updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $${idx++})`);
  vals.push(Date.now());
  vals.push(serverId, name);
  if ('transport_config' in fields && typeof db.queryOne === 'function') {
    const row = await db.queryOne<{ updated_at?: number | string }>(
      `UPDATE sessions SET ${parts.join(', ')} WHERE server_id = $${idx++} AND name = $${idx++} RETURNING updated_at`,
      vals,
    );
    const transportConfigVersion = parseCommittedRowVersion(row?.updated_at);
    return {
      updated: Boolean(row),
      ...(transportConfigVersion !== undefined ? { transportConfigVersion } : {}),
    };
  }
  const res = await db.execute(
    `UPDATE sessions SET ${parts.join(', ')} WHERE server_id = $${idx++} AND name = $${idx++}`,
    vals,
  );
  return { updated: (res.changes ?? 0) > 0 };
}

/**
 * Conditionally update `sessions.transport_config` only when neither `updated_at`
 * nor `transport_config` changed since the caller's read.
 */
export async function updateSessionTransportConfigCas(
  db: Database,
  serverId: string,
  name: string,
  expectedUpdatedAt: number,
  expectedTransportConfig: Record<string, unknown> | null,
  nextTransportConfig: Record<string, unknown> | null,
): Promise<SessionRowUpdateResult> {
  const nextUpdatedAt = Math.max(Date.now(), (Number.isFinite(expectedUpdatedAt) ? expectedUpdatedAt : 0) + 1);
  const nextJson = JSON.stringify(nextTransportConfig ?? {});
  const expectedJson = JSON.stringify(expectedTransportConfig ?? {});
  if (typeof db.queryOne === 'function') {
    const row = await db.queryOne<{ updated_at?: number | string }>(
      `UPDATE sessions
       SET transport_config = $1::jsonb, updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $2)
       WHERE server_id = $3
         AND name = $4
         AND updated_at = $5
         AND COALESCE(transport_config, '{}'::jsonb) = $6::jsonb
       RETURNING updated_at`,
      [nextJson, nextUpdatedAt, serverId, name, expectedUpdatedAt, expectedJson],
    );
    const transportConfigVersion = parseCommittedRowVersion(row?.updated_at);
    return {
      updated: Boolean(row),
      ...(transportConfigVersion !== undefined ? { transportConfigVersion } : {}),
    };
  }
  const res = await db.execute(
    `UPDATE sessions
     SET transport_config = $1::jsonb, updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $2)
     WHERE server_id = $3
       AND name = $4
       AND updated_at = $5
       AND COALESCE(transport_config, '{}'::jsonb) = $6::jsonb`,
    [nextJson, nextUpdatedAt, serverId, name, expectedUpdatedAt, expectedJson],
  );
  return { updated: (res.changes ?? 0) > 0 };
}

const SESSION_TEXT_TAIL_PG_TRIM_CHARS =
  "E' \\t\\n\\v\\f\\r\\u00a0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff'";
const SESSION_TEXT_TAIL_ICU_COLLATION = 'session_text_tail_icu';
const SESSION_TEXT_TAIL_ICU_DDL =
  `CREATE COLLATION IF NOT EXISTS ${SESSION_TEXT_TAIL_ICU_COLLATION} (provider = icu, locale = 'und-u-kk-true', deterministic = false)`;

function isMissingSessionTextTailCollationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (code !== '42704') return false;
  const message = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return message.includes(SESSION_TEXT_TAIL_ICU_COLLATION);
}

function isCollationCreateRaceError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  return code === '42710' || code === '23505';
}

async function ensureSessionTextTailCollation(db: Database): Promise<void> {
  try {
    await db.execute(SESSION_TEXT_TAIL_ICU_DDL);
  } catch (err) {
    if (!isCollationCreateRaceError(err)) throw err;
  }
}

export async function upsertSessionTextTailCacheEvent(
  db: Database,
  serverId: string,
  rawEvent: Record<string, unknown>,
): Promise<void> {
  const classified = classifySessionTextTailEvent(rawEvent);
  if (!classified) return;
  const serializedItem = JSON.stringify(classified.item);
  const sql = `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
     VALUES ($1, $2, jsonb_build_array($3::jsonb), $4, NOW())
     ON CONFLICT (server_id, session_name)
     DO UPDATE SET (events, latest_ts, updated_at) = (
       SELECT
         COALESCE(
           jsonb_agg(
             t.item
             ORDER BY t.ts ASC, t.event_id COLLATE "${SESSION_TEXT_TAIL_ICU_COLLATION}" ASC, t.first_ord ASC
           ),
           '[]'::jsonb
         ),
         TRUNC(MAX(t.ts))::bigint,
         NOW()
       FROM (
         SELECT
           deduped.item,
           deduped.ts,
           deduped.event_id,
           deduped.first_ord
         FROM (
           SELECT
             all_rows.item,
             all_rows.ts,
             all_rows.event_id,
             MIN(all_rows.ord) OVER (PARTITION BY all_rows.event_id COLLATE "C") AS first_ord,
             ROW_NUMBER() OVER (PARTITION BY all_rows.event_id COLLATE "C" ORDER BY all_rows.ord DESC) AS rn
           FROM (
             SELECT
               jsonb_strip_nulls(
                 jsonb_build_object(
                   'eventId', e.elem->>'eventId',
                   'ts', e.elem->'ts',
                   'type', e.elem->>'type',
                   'text', CASE
                     WHEN octet_length(trimmed_text.val) <= $6 THEN trimmed_text.val
                     ELSE COALESCE((
                       SELECT string_agg(u.ch, '' ORDER BY u.pos)
                       FROM (
                         SELECT
                           t.ch,
                           t.pos,
                           SUM(CASE WHEN ascii(t.ch) > 65535 THEN 2 ELSE 1 END) OVER (ORDER BY t.pos) AS u16
                         FROM string_to_table(trimmed_text.val, NULL) WITH ORDINALITY AS t(ch, pos)
                       ) AS u
                       WHERE u.u16 <= $6
                     ), '')
                   END,
                   'source', CASE
                     WHEN jsonb_typeof(e.elem->'source') IS NOT DISTINCT FROM 'string'
                      AND btrim(e.elem->>'source', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) <> ''
                     THEN btrim(e.elem->>'source', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS})
                     ELSE NULL
                   END,
                   'confidence', CASE
                     WHEN jsonb_typeof(e.elem->'confidence') IS NOT DISTINCT FROM 'string'
                      AND btrim(e.elem->>'confidence', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) <> ''
                     THEN btrim(e.elem->>'confidence', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS})
                     ELSE NULL
                   END
                 )
               ) AS item,
               (e.elem->>'ts')::numeric AS ts,
               e.elem->>'eventId' AS event_id,
               e.ord::bigint AS ord
             FROM jsonb_array_elements(
               CASE
                 WHEN jsonb_typeof(session_text_tail_cache.events) IS NOT DISTINCT FROM 'array'
                  AND NOT EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(session_text_tail_cache.events) AS chk
                    WHERE jsonb_typeof(chk) IS DISTINCT FROM 'object'
                       OR jsonb_typeof(chk->'eventId') IS DISTINCT FROM 'string'
                       OR jsonb_typeof(chk->'ts') IS DISTINCT FROM 'number'
                       OR jsonb_typeof(chk->'type') IS DISTINCT FROM 'string'
                       OR NOT COALESCE((chk->>'type') IN ('user.message', 'assistant.text'), FALSE)
                       OR jsonb_typeof(chk->'text') IS DISTINCT FROM 'string'
                       OR COALESCE(btrim(chk->>'text', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) = '', TRUE)
                  )
                 THEN session_text_tail_cache.events
                 ELSE '[]'::jsonb
               END
             ) WITH ORDINALITY AS e(elem, ord)
             CROSS JOIN LATERAL (
               SELECT btrim(e.elem->>'text', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) AS val
             ) AS trimmed_text
             UNION ALL
             SELECT
               $3::jsonb AS item,
               ($3::jsonb->>'ts')::numeric AS ts,
               $3::jsonb->>'eventId' AS event_id,
               9223372036854775807::bigint AS ord
           ) AS all_rows
         ) AS deduped
         WHERE deduped.rn = 1
         ORDER BY deduped.ts DESC, deduped.event_id COLLATE "${SESSION_TEXT_TAIL_ICU_COLLATION}" DESC, deduped.first_ord DESC
         LIMIT $5
       ) AS t
     )`;
  const params = [
    serverId,
    classified.sessionName,
    serializedItem,
    classified.item.ts,
    SESSION_TEXT_TAIL_CACHE_LIMIT,
    SESSION_TEXT_TAIL_TEXT_MAX_CHARS,
  ];
  try {
    await db.execute(sql, params);
  } catch (err) {
    if (!isMissingSessionTextTailCollationError(err)) throw err;
    await ensureSessionTextTailCollation(db);
    await db.execute(sql, params);
  }
}

export async function upsertSessionTextTailCacheEventsBatch(
  db: Database,
  entries: ReadonlyArray<{
    serverId: string;
    sessionName: string;
    items: SessionTextTailCacheItem[];
  }>,
): Promise<void> {
  if (entries.length === 0) return;

  const grouped = new Map<string, { serverId: string; sessionName: string; items: SessionTextTailCacheItem[] }>();
  for (const entry of entries) {
    if (!entry.serverId || !entry.sessionName || entry.items.length === 0) continue;
    const key = `${entry.serverId}\0${entry.sessionName}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.items.push(...entry.items);
    } else {
      grouped.set(key, {
        serverId: entry.serverId,
        sessionName: entry.sessionName,
        items: [...entry.items],
      });
    }
  }

  const serverIds: string[] = [];
  const sessionNames: string[] = [];
  const serializedItems: string[] = [];
  const latestTimestamps: number[] = [];

  for (const entry of grouped.values()) {
    const merged = mergeSessionTextTailCacheItems([], entry.items);
    if (merged.length === 0) continue;
    serverIds.push(entry.serverId);
    sessionNames.push(entry.sessionName);
    serializedItems.push(JSON.stringify(merged));
    latestTimestamps.push(Math.trunc(merged[merged.length - 1]!.ts));
  }

  if (serverIds.length === 0) return;

  const sql = `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
     SELECT v.server_id, v.session_name, v.events::jsonb, v.latest_ts, NOW()
       FROM UNNEST($3::text[], $4::text[], $5::text[], $6::bigint[]) AS v(server_id, session_name, events, latest_ts)
     ON CONFLICT (server_id, session_name)
     DO UPDATE SET (events, latest_ts, updated_at) = (
       SELECT
         COALESCE(
           jsonb_agg(
             t.item
             ORDER BY t.ts ASC, t.event_id COLLATE "${SESSION_TEXT_TAIL_ICU_COLLATION}" ASC, t.first_ord ASC
           ),
           '[]'::jsonb
         ),
         TRUNC(MAX(t.ts))::bigint,
         NOW()
       FROM (
         SELECT
           deduped.item,
           deduped.ts,
           deduped.event_id,
           deduped.first_ord
         FROM (
           SELECT
             all_rows.item,
             all_rows.ts,
             all_rows.event_id,
             MIN(all_rows.ord) OVER (PARTITION BY all_rows.event_id COLLATE "C") AS first_ord,
             ROW_NUMBER() OVER (PARTITION BY all_rows.event_id COLLATE "C" ORDER BY all_rows.ord DESC) AS rn
           FROM (
             SELECT
               jsonb_strip_nulls(
                 jsonb_build_object(
                   'eventId', e.elem->>'eventId',
                   'ts', e.elem->'ts',
                   'type', e.elem->>'type',
                   'text', CASE
                     WHEN octet_length(trimmed_text.val) <= $2 THEN trimmed_text.val
                     ELSE COALESCE((
                       SELECT string_agg(u.ch, '' ORDER BY u.pos)
                       FROM (
                         SELECT
                           t.ch,
                           t.pos,
                           SUM(CASE WHEN ascii(t.ch) > 65535 THEN 2 ELSE 1 END) OVER (ORDER BY t.pos) AS u16
                         FROM string_to_table(trimmed_text.val, NULL) WITH ORDINALITY AS t(ch, pos)
                       ) AS u
                       WHERE u.u16 <= $2
                     ), '')
                   END,
                   'source', CASE
                     WHEN jsonb_typeof(e.elem->'source') IS NOT DISTINCT FROM 'string'
                      AND btrim(e.elem->>'source', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) <> ''
                     THEN btrim(e.elem->>'source', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS})
                     ELSE NULL
                   END,
                   'confidence', CASE
                     WHEN jsonb_typeof(e.elem->'confidence') IS NOT DISTINCT FROM 'string'
                      AND btrim(e.elem->>'confidence', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) <> ''
                     THEN btrim(e.elem->>'confidence', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS})
                     ELSE NULL
                   END
                 )
               ) AS item,
               (e.elem->>'ts')::numeric AS ts,
               e.elem->>'eventId' AS event_id,
               e.ord::bigint AS ord
             FROM jsonb_array_elements(
               CASE
                 WHEN jsonb_typeof(session_text_tail_cache.events) IS NOT DISTINCT FROM 'array'
                  AND NOT EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(session_text_tail_cache.events) AS chk
                    WHERE jsonb_typeof(chk) IS DISTINCT FROM 'object'
                       OR jsonb_typeof(chk->'eventId') IS DISTINCT FROM 'string'
                       OR jsonb_typeof(chk->'ts') IS DISTINCT FROM 'number'
                       OR jsonb_typeof(chk->'type') IS DISTINCT FROM 'string'
                       OR NOT COALESCE((chk->>'type') IN ('user.message', 'assistant.text'), FALSE)
                       OR jsonb_typeof(chk->'text') IS DISTINCT FROM 'string'
                       OR COALESCE(btrim(chk->>'text', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) = '', TRUE)
                  )
                 THEN session_text_tail_cache.events
                 ELSE '[]'::jsonb
               END
             ) WITH ORDINALITY AS e(elem, ord)
             CROSS JOIN LATERAL (
               SELECT btrim(e.elem->>'text', ${SESSION_TEXT_TAIL_PG_TRIM_CHARS}) AS val
             ) AS trimmed_text
             UNION ALL
             SELECT
               n.elem AS item,
               (n.elem->>'ts')::numeric AS ts,
               n.elem->>'eventId' AS event_id,
               1000000000000::bigint + n.ord::bigint AS ord
             FROM jsonb_array_elements(EXCLUDED.events) WITH ORDINALITY AS n(elem, ord)
           ) AS all_rows
         ) AS deduped
         WHERE deduped.rn = 1
         ORDER BY deduped.ts DESC, deduped.event_id COLLATE "${SESSION_TEXT_TAIL_ICU_COLLATION}" DESC, deduped.first_ord DESC
         LIMIT $1
       ) AS t
     )`;
  const params = [
    SESSION_TEXT_TAIL_CACHE_LIMIT,
    SESSION_TEXT_TAIL_TEXT_MAX_CHARS,
    serverIds,
    sessionNames,
    serializedItems,
    latestTimestamps,
  ];
  try {
    await db.execute(sql, params);
  } catch (err) {
    if (!isMissingSessionTextTailCollationError(err)) throw err;
    await ensureSessionTextTailCollation(db);
    await db.execute(sql, params);
  }
}

const SESSION_TEXT_TAIL_COALESCE_WINDOW_MS = 2_500;

interface TailCacheCoalescerState {
  lastFlushAt: Map<string, number>;
  pending: Map<string, { serverId: string; sessionName: string; items: SessionTextTailCacheItem[] }>;
  timer: ReturnType<typeof setTimeout> | null;
  inFlightFlush: Promise<void>;
  inFlightImmediate: Set<{ serverId: string; done: Promise<void> }>;
}

const tailCacheCoalescerByDb = new WeakMap<Database, TailCacheCoalescerState>();

function getTailCacheCoalescerState(db: Database): TailCacheCoalescerState {
  let state = tailCacheCoalescerByDb.get(db);
  if (!state) {
    state = {
      lastFlushAt: new Map(),
      pending: new Map(),
      timer: null,
      inFlightFlush: Promise.resolve(),
      inFlightImmediate: new Set(),
    };
    tailCacheCoalescerByDb.set(db, state);
  }
  return state;
}

function mergeIntoTailCachePending(
  state: TailCacheCoalescerState,
  serverId: string,
  sessionName: string,
  items: SessionTextTailCacheItem[],
  prependOlder: boolean,
): void {
  if (items.length === 0) return;
  const key = `${serverId}\0${sessionName}`;
  const current = state.pending.get(key);
  if (current) {
    current.items = prependOlder
      ? mergeSessionTextTailCacheItems(items, current.items)
      : mergeSessionTextTailCacheItems(current.items, items);
  } else {
    state.pending.set(key, {
      serverId,
      sessionName,
      items: mergeSessionTextTailCacheItems([], items),
    });
  }
}

function scheduleTailCacheBatchTimer(db: Database, state: TailCacheCoalescerState): void {
  if (state.timer || state.pending.size === 0) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushTailCacheEntries(db, state, [...state.pending.keys()]).catch(() => undefined);
  }, SESSION_TEXT_TAIL_COALESCE_WINDOW_MS);
  state.timer.unref?.();
}

function flushTailCacheEntries(
  db: Database,
  state: TailCacheCoalescerState,
  keys: string[],
): Promise<void> {
  if (keys.length === 0) return state.inFlightFlush;
  const captured: Array<{
    key: string;
    serverId: string;
    sessionName: string;
    items: SessionTextTailCacheItem[];
    flushTs: number;
  }> = [];
  const now = Date.now();
  for (const key of keys) {
    const entry = state.pending.get(key);
    if (!entry) continue;
    state.pending.delete(key);
    captured.push({
      key,
      serverId: entry.serverId,
      sessionName: entry.sessionName,
      items: [...entry.items],
      flushTs: now,
    });
    state.lastFlushAt.set(key, now);
  }
  if (captured.length === 0) return state.inFlightFlush;
  const entries = captured.map(({ serverId, sessionName, items }) => ({ serverId, sessionName, items }));
  const run = state.inFlightFlush.then(async () => {
    try {
      await upsertSessionTextTailCacheEventsBatch(db, entries);
    } catch (err) {
      for (const item of captured) {
        mergeIntoTailCachePending(state, item.serverId, item.sessionName, item.items, true);
        if (state.lastFlushAt.get(item.key) === item.flushTs) {
          state.lastFlushAt.delete(item.key);
        }
      }
      scheduleTailCacheBatchTimer(db, state);
      throw err;
    }
  });
  // Keep subsequent flushes runnable even if one batch rejects.
  state.inFlightFlush = run.catch(() => undefined);
  return run;
}

async function awaitInFlightImmediateWrites(
  state: TailCacheCoalescerState,
  serverId?: string,
): Promise<void> {
  while (true) {
    const matching = [...state.inFlightImmediate]
      .filter((entry) => !serverId || entry.serverId === serverId)
      .map((entry) => entry.done);
    if (matching.length === 0) return;
    await Promise.all(matching);
  }
}

export async function scheduleSessionTextTailCacheEvent(
  db: Database,
  serverId: string,
  rawEvent: Record<string, unknown>,
  onImmediateWrite: (
    targetDb: Database,
    targetServerId: string,
    event: Record<string, unknown>,
  ) => Promise<void> = upsertSessionTextTailCacheEvent,
): Promise<void> {
  const classified = classifySessionTextTailEvent(rawEvent);
  if (!classified) return;
  const state = getTailCacheCoalescerState(db);
  const key = `${serverId}\0${classified.sessionName}`;
  const now = Date.now();
  const lastAt = state.lastFlushAt.get(key) ?? 0;

  if (!state.pending.has(key) && now - lastAt >= SESSION_TEXT_TAIL_COALESCE_WINDOW_MS) {
    state.lastFlushAt.set(key, now);
    const runImmediate = (async () => {
      try {
        await onImmediateWrite(db, serverId, rawEvent);
      } catch (err) {
        mergeIntoTailCachePending(state, serverId, classified.sessionName, [classified.item], true);
        if (state.lastFlushAt.get(key) === now) {
          state.lastFlushAt.delete(key);
        }
        scheduleTailCacheBatchTimer(db, state);
        throw err;
      }
    })();
    const tracker = {
      serverId,
      done: runImmediate.catch(() => undefined),
    };
    state.inFlightImmediate.add(tracker);
    void tracker.done.finally(() => {
      state.inFlightImmediate.delete(tracker);
    });
    await runImmediate;
    return;
  }

  mergeIntoTailCachePending(state, serverId, classified.sessionName, [classified.item], false);
  scheduleTailCacheBatchTimer(db, state);
}

export async function flushSessionTextTailCacheForServer(db: Database, serverId: string): Promise<void> {
  const state = tailCacheCoalescerByDb.get(db);
  if (!state) return;
  await awaitInFlightImmediateWrites(state, serverId);
  await state.inFlightFlush;
  const prefix = `${serverId}\0`;
  const keys = [...state.pending.keys()].filter((key) => key.startsWith(prefix));
  await flushTailCacheEntries(db, state, keys);
  for (const key of [...state.lastFlushAt.keys()]) {
    if (key.startsWith(prefix)) state.lastFlushAt.delete(key);
  }
}

export async function flushAllSessionTextTailCacheWrites(db: Database): Promise<void> {
  const state = tailCacheCoalescerByDb.get(db);
  if (!state) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  await awaitInFlightImmediateWrites(state);
  await state.inFlightFlush;
  const keys = [...state.pending.keys()];
  await flushTailCacheEntries(db, state, keys);
}

export async function getSessionTextTailCache(
  db: Database,
  serverId: string,
  sessionName: string,
): Promise<SessionTextTailCacheItem[]> {
  const row = await db.queryOne<Pick<DbSessionTextTailCacheRow, 'events'>>(
    `SELECT events
       FROM session_text_tail_cache
      WHERE server_id = $1 AND session_name = $2`,
    [serverId, sessionName],
  );
  const events = parseSessionTextTailCacheEvents(row?.events ?? null);
  return events.length > SESSION_TEXT_TAIL_CACHE_LIMIT
    ? events.slice(events.length - SESSION_TEXT_TAIL_CACHE_LIMIT)
    : events;
}

export async function replaceSessionTextTailCache(
  db: Database,
  serverId: string,
  sessionName: string,
  events: SessionTextTailCacheItem[],
): Promise<void> {
  const bounded = mergeSessionTextTailCacheItems([], events);
  const latestTs = bounded.length > 0 ? bounded[bounded.length - 1]!.ts : null;
  await db.execute(
    `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, NOW())
     ON CONFLICT (server_id, session_name)
     DO UPDATE SET events = EXCLUDED.events, latest_ts = EXCLUDED.latest_ts, updated_at = NOW()`,
    [serverId, sessionName, JSON.stringify(bounded), latestTs],
  );
}

// ── Quick data ────────────────────────────────────────────────────────────

const EMPTY_QUICK_DATA: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };
export const QUICK_DATA_ABSENT_VERSION = 'v1:absent';

export interface QuickDataSnapshotRecord {
  data: QuickData;
  version: string;
}

export function computeQuickDataVersion(rawData: string, updatedAt: number): string {
  const digest = createHash('sha256').update(`${updatedAt}:${rawData}`).digest('hex').slice(0, 24);
  return `v1:${digest}`;
}

function parseQuickDataRow(rawData: string): QuickData {
  try {
    return JSON.parse(rawData) as QuickData;
  } catch {
    return { ...EMPTY_QUICK_DATA };
  }
}

export async function getQuickDataSnapshot(db: Database, userId: string): Promise<QuickDataSnapshotRecord> {
  const row = await db.queryOne<{ data: string; updated_at: number }>(
    'SELECT data, updated_at FROM user_quick_data WHERE user_id = $1',
    [userId],
  );
  if (!row) {
    return { data: { ...EMPTY_QUICK_DATA }, version: QUICK_DATA_ABSENT_VERSION };
  }
  const updatedAt = Number(row.updated_at ?? 0);
  return {
    data: parseQuickDataRow(row.data),
    version: computeQuickDataVersion(row.data, updatedAt),
  };
}

export async function getQuickData(db: Database, userId: string): Promise<QuickData> {
  const snapshot = await getQuickDataSnapshot(db, userId);
  return snapshot.data;
}

export async function upsertQuickData(db: Database, userId: string, data: QuickData): Promise<{ version: string }> {
  const nextRaw = JSON.stringify(data);
  const updatedAt = Date.now();
  await db.execute(
    'INSERT INTO user_quick_data (user_id, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
    [userId, nextRaw, updatedAt],
  );
  return { version: computeQuickDataVersion(nextRaw, updatedAt) };
}

export async function upsertQuickDataConditional(
  db: Database,
  userId: string,
  data: QuickData,
  expectedVersion: string,
): Promise<{ ok: true; data: QuickData; version: string } | { ok: false; current: QuickDataSnapshotRecord }> {
  return db.transaction(async (tx) => {
    const currentRow = await tx.queryOne<{ data: string; updated_at: number }>(
      'SELECT data, updated_at FROM user_quick_data WHERE user_id = $1',
      [userId],
    );
    const nextRaw = JSON.stringify(data);
    if (!currentRow) {
      if (expectedVersion !== QUICK_DATA_ABSENT_VERSION) {
        return { ok: false, current: { data: { ...EMPTY_QUICK_DATA }, version: QUICK_DATA_ABSENT_VERSION } };
      }
      const nextUpdatedAt = Date.now();
      const insertRes = await tx.execute(
        `INSERT INTO user_quick_data (user_id, data, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT(user_id) DO NOTHING`,
        [userId, nextRaw, nextUpdatedAt],
      );
      if ((insertRes.changes ?? 0) === 0) {
        return { ok: false, current: await getQuickDataSnapshot(tx, userId) };
      }
      return {
        ok: true,
        data,
        version: computeQuickDataVersion(nextRaw, nextUpdatedAt),
      };
    }

    const currentUpdatedAt = Number(currentRow.updated_at ?? 0);
    const currentVersion = computeQuickDataVersion(currentRow.data, currentUpdatedAt);
    if (currentVersion !== expectedVersion) {
      return {
        ok: false,
        current: {
          data: parseQuickDataRow(currentRow.data),
          version: currentVersion,
        },
      };
    }

    const nextUpdatedAt = Math.max(Date.now(), currentUpdatedAt + 1);
    const updateRes = await tx.execute(
      `UPDATE user_quick_data
          SET data = $1, updated_at = $2
        WHERE user_id = $3 AND updated_at = $4 AND data = $5`,
      [nextRaw, nextUpdatedAt, userId, currentRow.updated_at, currentRow.data],
    );
    if ((updateRes.changes ?? 0) === 0) {
      return { ok: false, current: await getQuickDataSnapshot(tx, userId) };
    }
    return {
      ok: true,
      data,
      version: computeQuickDataVersion(nextRaw, nextUpdatedAt),
    };
  });
}

// ── Sub-sessions ──────────────────────────────────────────────────────────

export interface DbSubSession {
  id: string;
  server_id: string;
  type: string;
  shell_bin: string | null;
  cwd: string | null;
  label: string | null;
  closed_at: number | null;
  created_at: number;
  updated_at: number;
  cc_session_id: string | null;
  gemini_session_id: string | null;
  parent_session: string | null;
  sort_order: number | null;
  runtime_type: string | null;
  provider_id: string | null;
  provider_session_id: string | null;
  description: string | null;
  cc_preset_id: string | null;
  requested_model: string | null;
  active_model: string | null;
  effort: string | null;
  transport_config: Record<string, unknown> | string | null;
  execution_clone_metadata: Record<string, unknown> | string | null;
  quota_label?: string | null;
  quota_usage_label?: string | null;
  quota_meta?: ProviderQuotaMeta | string | null;
  quota_updated_at?: number | string | null;
  quota_switch_version?: number | string | null;
  /**
   * Projected from `execution_clone_metadata` by {@link projectSubSessionRow}.
   * Present only for execution-clone rows; lets the grouped execution-detail
   * view discriminate clones and group them by `parentRunId`. Never persisted
   * as its own column.
   */
  executionCloneKind?: typeof EXECUTION_CLONE_KIND;
  /** Projected parent run id from `execution_clone_metadata`; clones only. */
  parentRunId?: string;
}

function coerceJsonRecord(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> | null {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return null;
}

/**
 * Coerce the `execution_clone_metadata` JSONB column (which the driver may hand
 * back as a parsed object OR a raw JSON string) into a plain record, or null.
 */
function coerceExecutionCloneMetadata(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> | null {
  return coerceJsonRecord(raw);
}

export function coerceSubSessionTransportConfig(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  return coerceJsonRecord(raw) ?? {};
}

/**
 * Pure predicate: is this sub-session row a dedicated execution clone? True only
 * when `execution_clone_metadata.kind === EXECUTION_CLONE_KIND`. Tolerant of the
 * column arriving as either a parsed object or a JSON string.
 */
export function isExecutionCloneRow(row: Pick<DbSubSession, 'execution_clone_metadata'>): boolean {
  const meta = coerceExecutionCloneMetadata(row.execution_clone_metadata);
  return meta?.kind === EXECUTION_CLONE_KIND;
}

/**
 * Pure projection: derive `executionCloneKind` / `parentRunId` from
 * `execution_clone_metadata` onto a copy of the row. Non-clone rows are returned
 * with the projected fields absent. Existing fields are preserved verbatim.
 */
export function projectSubSessionRow(row: DbSubSession): DbSubSession {
  const meta = coerceExecutionCloneMetadata(row.execution_clone_metadata);
  if (meta?.kind !== EXECUTION_CLONE_KIND) return row;
  const parentRunId = typeof meta.parentRunId === 'string' ? meta.parentRunId : undefined;
  return {
    ...row,
    executionCloneKind: EXECUTION_CLONE_KIND,
    ...(parentRunId !== undefined ? { parentRunId } : {}),
  };
}

export interface GetSubSessionsOptions {
  /**
   * When false (default), execution clones
   * (`execution_clone_metadata.kind === 'execution_clone'`) are EXCLUDED so they
   * never clutter the normal session/sub-session listing surfaces. Set true only
   * for the grouped execution-detail projection, which groups by `parentRunId`.
   */
  includeExecutionClones?: boolean;
}

export async function getSubSessionsByServer(
  db: Database,
  serverId: string,
  opts?: GetSubSessionsOptions,
): Promise<DbSubSession[]> {
  const rows = await db.query<DbSubSession>(
    'SELECT * FROM sub_sessions WHERE server_id = $1 AND closed_at IS NULL ORDER BY sort_order ASC NULLS LAST, created_at ASC',
    [serverId],
  );
  const includeClones = opts?.includeExecutionClones === true;
  const result: DbSubSession[] = [];
  for (const row of rows) {
    if (!includeClones && isExecutionCloneRow(row)) continue;
    result.push(projectSubSessionRow(row));
  }
  return result;
}

export async function getSubSessionByProviderSessionId(
  db: Database,
  serverId: string,
  providerSessionId: string,
): Promise<DbSubSession | null> {
  return db.queryOne<DbSubSession>(
    'SELECT * FROM sub_sessions WHERE server_id = $1 AND provider_session_id = $2 AND closed_at IS NULL',
    [serverId, providerSessionId],
  );
}

export async function getSubSessionById(db: Database, id: string, serverId: string): Promise<DbSubSession | null> {
  return db.queryOne<DbSubSession>(
    'SELECT * FROM sub_sessions WHERE id = $1 AND server_id = $2',
    [id, serverId],
  );
}

export async function getSubSessionsByIds(
  db: Database,
  serverId: string,
  ids: readonly string[],
): Promise<DbSubSession[]> {
  if (ids.length === 0) return [];
  const uniqueIds = Array.from(new Set(ids));
  const placeholders = uniqueIds.map((_, i) => `$${i + 2}`).join(', ');
  return db.query<DbSubSession>(
    `SELECT * FROM sub_sessions WHERE server_id = $1 AND id IN (${placeholders})`,
    [serverId, ...uniqueIds],
  );
}

export interface CommittedSubSessionTransport {
  transportConfig: Record<string, unknown>;
  transportConfigVersion: number;
  quotaUpdatedAt?: number | null;
  quotaEmpty?: boolean;
  switchedOrReopened?: boolean;
}

export interface UpsertSubSessionResult {
  row: DbSubSession;
  confirmedTransport: CommittedSubSessionTransport | null;
}

export async function upsertSubSessionWithResult(
  db: Database,
  id: string,
  serverId: string,
  type: string,
  shellBin: string | null,
  cwd: string | null,
  label: string | null,
  ccSessionId: string | null,
  geminiSessionId: string | null = null,
  parentSession: string | null = null,
  runtimeType: string | null = null,
  providerId: string | null = null,
  providerSessionId: string | null = null,
  description: string | null = null,
  ccPresetId: string | null = null,
  requestedModel: string | null = null,
  activeModel: string | null = null,
  effort: string | null = null,
  transportConfig: Record<string, unknown> | null = null,
  executionCloneMetadata: Record<string, unknown> | null = null,
): Promise<UpsertSubSessionResult> {
  const now = Date.now();
  // Clone-aware identity upsert: when the INCOMING row is an execution clone
  // (its execution_clone_metadata.kind === 'execution_clone'), the runtime
  // identity columns are written from EXCLUDED (expected NULL) WITHOUT the
  // COALESCE fallback to the prior row — so stale identity never survives a
  // conflict for a clone. Non-clone rows keep the existing COALESCE behavior.
  // Transport config authority: INSERT initializes newly created rows, while
  // ON CONFLICT syncs update metadata only and preserve `sub_sessions.transport_config`
  // unconditionally (explicit writes own existing rows' transport_config).
  const params: unknown[] = [
    id,
    serverId,
    type,
    shellBin,
    cwd,
    label,
    ccSessionId,
    geminiSessionId,
    parentSession,
    runtimeType,
    providerId,
    providerSessionId,
    description,
    now,
    now,
    ccPresetId,
    requestedModel,
    activeModel,
    effort,
    JSON.stringify(transportConfig ?? {}),
    executionCloneMetadata == null ? null : JSON.stringify(executionCloneMetadata),
  ];
  const baseSql = `INSERT INTO sub_sessions (id, server_id, type, shell_bin, cwd, label, closed_at, cc_session_id, gemini_session_id, parent_session, runtime_type, provider_id, provider_session_id, description, created_at, updated_at, cc_preset_id, requested_model, active_model, effort, transport_config, execution_clone_metadata)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21::jsonb)
     ON CONFLICT (id, server_id) DO UPDATE SET type = EXCLUDED.type, shell_bin = EXCLUDED.shell_bin, cwd = EXCLUDED.cwd, label = COALESCE(EXCLUDED.label, sub_sessions.label), closed_at = NULL, cc_session_id = CASE WHEN EXCLUDED.execution_clone_metadata->>'kind' = 'execution_clone' THEN EXCLUDED.cc_session_id ELSE COALESCE(EXCLUDED.cc_session_id, sub_sessions.cc_session_id) END, gemini_session_id = CASE WHEN EXCLUDED.execution_clone_metadata->>'kind' = 'execution_clone' THEN EXCLUDED.gemini_session_id ELSE COALESCE(EXCLUDED.gemini_session_id, sub_sessions.gemini_session_id) END, parent_session = COALESCE(EXCLUDED.parent_session, sub_sessions.parent_session), runtime_type = COALESCE(EXCLUDED.runtime_type, sub_sessions.runtime_type), provider_id = COALESCE(EXCLUDED.provider_id, sub_sessions.provider_id), provider_session_id = CASE WHEN EXCLUDED.execution_clone_metadata->>'kind' = 'execution_clone' THEN EXCLUDED.provider_session_id ELSE COALESCE(EXCLUDED.provider_session_id, sub_sessions.provider_session_id) END, description = COALESCE(EXCLUDED.description, sub_sessions.description), updated_at = GREATEST(COALESCE(sub_sessions.updated_at, 0) + 1, EXCLUDED.updated_at), cc_preset_id = COALESCE(EXCLUDED.cc_preset_id, sub_sessions.cc_preset_id), requested_model = COALESCE(EXCLUDED.requested_model, sub_sessions.requested_model), active_model = COALESCE(EXCLUDED.active_model, sub_sessions.active_model), effort = COALESCE(EXCLUDED.effort, sub_sessions.effort), transport_config = sub_sessions.transport_config, execution_clone_metadata = EXCLUDED.execution_clone_metadata, quota_label = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN NULL ELSE sub_sessions.quota_label END, quota_usage_label = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN NULL ELSE sub_sessions.quota_usage_label END, quota_meta = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN NULL ELSE sub_sessions.quota_meta END, quota_updated_at = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN GREATEST(COALESCE(sub_sessions.quota_updated_at, 0), GREATEST(COALESCE(sub_sessions.updated_at, 0) + 1, EXCLUDED.updated_at)) ELSE sub_sessions.quota_updated_at END, quota_switch_version = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN GREATEST(COALESCE(sub_sessions.quota_updated_at, 0), GREATEST(COALESCE(sub_sessions.updated_at, 0) + 1, EXCLUDED.updated_at)) ELSE sub_sessions.quota_switch_version END`;

  let committed: DbSubSession | null = null;
  if (typeof db.queryOne === 'function') {
    const raw = await db.queryOne<DbSubSession>(`${baseSql} RETURNING *`, params);
    if (raw && raw.id === id && parseCommittedRowVersion(raw.updated_at) !== undefined) {
      committed = raw;
    }
  } else {
    await db.execute(baseSql, params);
  }

  const committedVersion = committed ? parseCommittedRowVersion(committed.updated_at) : undefined;
  const committedQuotaUpdatedAt = committed ? (parseCommittedRowVersion(committed.quota_updated_at) ?? null) : null;
  const committedSwitchVersion = committed ? (parseCommittedRowVersion(committed.quota_switch_version) ?? null) : null;
  const confirmedTransport: CommittedSubSessionTransport | null = committed && committedVersion !== undefined
    ? {
        transportConfig: coerceSubSessionTransportConfig(committed.transport_config),
        transportConfigVersion: committedVersion,
        quotaUpdatedAt: committedQuotaUpdatedAt,
        quotaEmpty: committed.quota_label == null && committed.quota_usage_label == null && committed.quota_meta == null,
        switchedOrReopened: committedSwitchVersion !== null && committedQuotaUpdatedAt !== null && committedQuotaUpdatedAt === committedVersion && committedQuotaUpdatedAt === committedSwitchVersion,
      }
    : null;

  return {
    row: {
      id,
      server_id: serverId,
      type,
      shell_bin: shellBin,
      cwd,
      label,
      closed_at: null,
      cc_session_id: ccSessionId,
      gemini_session_id: geminiSessionId,
      parent_session: parentSession,
      sort_order: committed?.sort_order ?? null,
      runtime_type: runtimeType,
      provider_id: providerId,
      provider_session_id: providerSessionId,
      description,
      created_at: committed?.created_at ?? now,
      updated_at: confirmedTransport?.transportConfigVersion ?? now,
      cc_preset_id: ccPresetId,
      requested_model: requestedModel,
      active_model: activeModel,
      effort,
      transport_config: confirmedTransport?.transportConfig ?? (transportConfig ?? {}),
      execution_clone_metadata: executionCloneMetadata,
    },
    confirmedTransport,
  };
}

export async function createSubSession(
  db: Database,
  id: string,
  serverId: string,
  type: string,
  shellBin: string | null,
  cwd: string | null,
  label: string | null,
  ccSessionId: string | null,
  geminiSessionId: string | null = null,
  parentSession: string | null = null,
  runtimeType: string | null = null,
  providerId: string | null = null,
  providerSessionId: string | null = null,
  description: string | null = null,
  ccPresetId: string | null = null,
  requestedModel: string | null = null,
  activeModel: string | null = null,
  effort: string | null = null,
  transportConfig: Record<string, unknown> | null = null,
  executionCloneMetadata: Record<string, unknown> | null = null,
): Promise<DbSubSession> {
  const result = await upsertSubSessionWithResult(
    db,
    id,
    serverId,
    type,
    shellBin,
    cwd,
    label,
    ccSessionId,
    geminiSessionId,
    parentSession,
    runtimeType,
    providerId,
    providerSessionId,
    description,
    ccPresetId,
    requestedModel,
    activeModel,
    effort,
    transportConfig,
    executionCloneMetadata,
  );
  return result.row;
}

export interface SubSessionBatchUpsertInput {
  id: string;
  serverId: string;
  type: string;
  shellBin: string | null;
  cwd: string | null;
  label: string | null;
  ccSessionId: string | null;
  geminiSessionId?: string | null;
  parentSession?: string | null;
  runtimeType?: string | null;
  providerId?: string | null;
  providerSessionId?: string | null;
  description?: string | null;
  ccPresetId?: string | null;
  requestedModel?: string | null;
  activeModel?: string | null;
  effort?: string | null;
  transportConfig?: Record<string, unknown> | null;
  executionCloneMetadata?: Record<string, unknown> | null;
}

export async function createSubSessionsBatch(
  db: Database,
  rows: SubSessionBatchUpsertInput[],
): Promise<Map<string, CommittedSubSessionTransport>> {
  const confirmedById = new Map<string, CommittedSubSessionTransport>();
  if (rows.length === 0) return confirmedById;
  // Deduplicate by (id, serverId) keeping the latest entry so PostgreSQL
  // ON CONFLICT DO UPDATE never hits a single-statement duplicate conflict.
  const dedupedMap = new Map<string, SubSessionBatchUpsertInput>();
  for (const row of rows) {
    dedupedMap.set(`${row.serverId}\0${row.id}`, row);
  }
  const deduped = Array.from(dedupedMap.values());
  const now = Date.now();
  const params: unknown[] = [];
  const tuples: string[] = [];
  for (let i = 0; i < deduped.length; i += 1) {
    const r = deduped[i];
    const base = i * 21;
    tuples.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, NULL, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}, $${base + 15}, $${base + 16}, $${base + 17}, $${base + 18}, $${base + 19}, $${base + 20}::jsonb, $${base + 21}::jsonb)`,
    );
    params.push(
      r.id,
      r.serverId,
      r.type,
      r.shellBin ?? null,
      r.cwd ?? null,
      r.label ?? null,
      r.ccSessionId ?? null,
      r.geminiSessionId ?? null,
      r.parentSession ?? null,
      r.runtimeType ?? null,
      r.providerId ?? null,
      r.providerSessionId ?? null,
      r.description ?? null,
      now,
      now,
      r.ccPresetId ?? null,
      r.requestedModel ?? null,
      r.activeModel ?? null,
      r.effort ?? null,
      JSON.stringify(r.transportConfig ?? {}),
      r.executionCloneMetadata == null ? null : JSON.stringify(r.executionCloneMetadata),
    );
  }
  const baseSql = `INSERT INTO sub_sessions (id, server_id, type, shell_bin, cwd, label, closed_at, cc_session_id, gemini_session_id, parent_session, runtime_type, provider_id, provider_session_id, description, created_at, updated_at, cc_preset_id, requested_model, active_model, effort, transport_config, execution_clone_metadata)
     VALUES ${tuples.join(', ')}
     ON CONFLICT (id, server_id) DO UPDATE SET type = EXCLUDED.type, shell_bin = EXCLUDED.shell_bin, cwd = EXCLUDED.cwd, label = COALESCE(EXCLUDED.label, sub_sessions.label), closed_at = NULL, cc_session_id = CASE WHEN EXCLUDED.execution_clone_metadata->>'kind' = 'execution_clone' THEN EXCLUDED.cc_session_id ELSE COALESCE(EXCLUDED.cc_session_id, sub_sessions.cc_session_id) END, gemini_session_id = CASE WHEN EXCLUDED.execution_clone_metadata->>'kind' = 'execution_clone' THEN EXCLUDED.gemini_session_id ELSE COALESCE(EXCLUDED.gemini_session_id, sub_sessions.gemini_session_id) END, parent_session = COALESCE(EXCLUDED.parent_session, sub_sessions.parent_session), runtime_type = COALESCE(EXCLUDED.runtime_type, sub_sessions.runtime_type), provider_id = COALESCE(EXCLUDED.provider_id, sub_sessions.provider_id), provider_session_id = CASE WHEN EXCLUDED.execution_clone_metadata->>'kind' = 'execution_clone' THEN EXCLUDED.provider_session_id ELSE COALESCE(EXCLUDED.provider_session_id, sub_sessions.provider_session_id) END, description = COALESCE(EXCLUDED.description, sub_sessions.description), updated_at = GREATEST(COALESCE(sub_sessions.updated_at, 0) + 1, EXCLUDED.updated_at), cc_preset_id = COALESCE(EXCLUDED.cc_preset_id, sub_sessions.cc_preset_id), requested_model = COALESCE(EXCLUDED.requested_model, sub_sessions.requested_model), active_model = COALESCE(EXCLUDED.active_model, sub_sessions.active_model), effort = COALESCE(EXCLUDED.effort, sub_sessions.effort), transport_config = sub_sessions.transport_config, execution_clone_metadata = EXCLUDED.execution_clone_metadata, quota_label = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN NULL ELSE sub_sessions.quota_label END, quota_usage_label = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN NULL ELSE sub_sessions.quota_usage_label END, quota_meta = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN NULL ELSE sub_sessions.quota_meta END, quota_updated_at = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN GREATEST(COALESCE(sub_sessions.quota_updated_at, 0), GREATEST(COALESCE(sub_sessions.updated_at, 0) + 1, EXCLUDED.updated_at)) ELSE sub_sessions.quota_updated_at END, quota_switch_version = CASE WHEN sub_sessions.type IS DISTINCT FROM EXCLUDED.type OR sub_sessions.closed_at IS NOT NULL THEN GREATEST(COALESCE(sub_sessions.quota_updated_at, 0), GREATEST(COALESCE(sub_sessions.updated_at, 0) + 1, EXCLUDED.updated_at)) ELSE sub_sessions.quota_switch_version END`;

  if (typeof db.query === 'function') {
    const returned = await db.query<
      Pick<DbSubSession, 'id' | 'transport_config' | 'updated_at' | 'quota_updated_at' | 'quota_switch_version' | 'quota_label' | 'quota_usage_label' | 'quota_meta'>
    >(
      `${baseSql} RETURNING id, transport_config, updated_at, quota_updated_at, quota_switch_version, quota_label, quota_usage_label, quota_meta`,
      params,
    );
    for (const row of returned) {
      if (typeof row?.id !== 'string' || !row.id) continue;
      const version = parseCommittedRowVersion(row.updated_at);
      if (version === undefined) continue;
      const quotaUpdatedAt = parseCommittedRowVersion(row.quota_updated_at) ?? null;
      const switchVersion = parseCommittedRowVersion(row.quota_switch_version) ?? null;
      confirmedById.set(row.id, {
        transportConfig: coerceSubSessionTransportConfig(row.transport_config),
        transportConfigVersion: version,
        quotaUpdatedAt,
        quotaEmpty: row.quota_label == null && row.quota_usage_label == null && row.quota_meta == null,
        switchedOrReopened: switchVersion !== null && quotaUpdatedAt !== null && quotaUpdatedAt === version && quotaUpdatedAt === switchVersion,
      });
    }
    return confirmedById;
  }

  await db.execute(baseSql, params);
  return confirmedById;
}

export async function updateSubSession(
  db: Database,
  id: string,
  serverId: string,
  fields: {
    type?: string;
    label?: string | null;
    closed_at?: number | null;
    gemini_session_id?: string | null;
    sort_order?: number | null;
    description?: string | null;
    cwd?: string | null;
    cc_preset_id?: string | null;
    requested_model?: string | null;
    active_model?: string | null;
    effort?: string | null;
    transport_config?: Record<string, unknown> | null;
  },
): Promise<SessionRowUpdateResult> {
  const parts: string[] = [];
  const vals: unknown[] = [];
  let idx = 1;
  if ('type' in fields && typeof fields.type === 'string' && fields.type.trim()) {
    const typeParamIdx = idx++;
    const typeSwitchTsIdx = idx++;
    parts.push(`type = $${typeParamIdx}`);
    vals.push(fields.type.trim());
    parts.push(
      `quota_label = CASE WHEN sub_sessions.type IS DISTINCT FROM $${typeParamIdx} THEN NULL ELSE sub_sessions.quota_label END`,
      `quota_usage_label = CASE WHEN sub_sessions.type IS DISTINCT FROM $${typeParamIdx} THEN NULL ELSE sub_sessions.quota_usage_label END`,
      `quota_meta = CASE WHEN sub_sessions.type IS DISTINCT FROM $${typeParamIdx} THEN NULL ELSE sub_sessions.quota_meta END`,
      `quota_updated_at = CASE WHEN sub_sessions.type IS DISTINCT FROM $${typeParamIdx} THEN GREATEST(COALESCE(sub_sessions.quota_updated_at, 0), $${typeSwitchTsIdx}) ELSE sub_sessions.quota_updated_at END`,
      `quota_switch_version = CASE WHEN sub_sessions.type IS DISTINCT FROM $${typeParamIdx} THEN GREATEST(COALESCE(sub_sessions.quota_updated_at, 0), $${typeSwitchTsIdx}) ELSE sub_sessions.quota_switch_version END`,
    );
    vals.push(Date.now());
  }
  if ('label' in fields) { parts.push(`label = $${idx++}`); vals.push(fields.label ?? null); }
  if ('closed_at' in fields) { parts.push(`closed_at = $${idx++}`); vals.push(fields.closed_at ?? null); }
  if ('gemini_session_id' in fields) { parts.push(`gemini_session_id = $${idx++}`); vals.push(fields.gemini_session_id ?? null); }
  if ('sort_order' in fields) { parts.push(`sort_order = $${idx++}`); vals.push(fields.sort_order ?? null); }
  if ('description' in fields) { parts.push(`description = $${idx++}`); vals.push(fields.description ?? null); }
  if ('cwd' in fields) { parts.push(`cwd = $${idx++}`); vals.push(fields.cwd ?? null); }
  if ('cc_preset_id' in fields) { parts.push(`cc_preset_id = $${idx++}`); vals.push(fields.cc_preset_id ?? null); }
  if ('requested_model' in fields) { parts.push(`requested_model = $${idx++}`); vals.push(fields.requested_model ?? null); }
  if ('active_model' in fields) { parts.push(`active_model = $${idx++}`); vals.push(fields.active_model ?? null); }
  if ('effort' in fields) { parts.push(`effort = $${idx++}`); vals.push(fields.effort ?? null); }
  if ('transport_config' in fields) { parts.push(`transport_config = $${idx++}::jsonb`); vals.push(JSON.stringify(fields.transport_config ?? {})); }
  if (parts.length === 0) return { updated: false };
  parts.push(`updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $${idx++})`);
  vals.push(Date.now());
  vals.push(id, serverId);
  if (typeof db.queryOne === 'function') {
    const row = await db.queryOne<{ updated_at?: number | string }>(
      `UPDATE sub_sessions SET ${parts.join(', ')} WHERE id = $${idx++} AND server_id = $${idx++} RETURNING updated_at`,
      vals,
    );
    const transportConfigVersion = parseCommittedRowVersion(row?.updated_at);
    return {
      updated: Boolean(row),
      ...(transportConfigVersion !== undefined ? { transportConfigVersion } : {}),
    };
  }
  const res = await db.execute(
    `UPDATE sub_sessions SET ${parts.join(', ')} WHERE id = $${idx++} AND server_id = $${idx++}`,
    vals,
  );
  return { updated: (res.changes ?? 0) > 0 };
}

/**
 * Atomically set or remove only the `pinned` key inside `sub_sessions.transport_config`
 * without clobbering concurrent updates to sibling keys (such as `uiLocale` or
 * `supervision`). Returns the committed JSONB object and monotonic `updated_at` version.
 */
export async function patchSubSessionPinned(
  db: Database,
  id: string,
  serverId: string,
  pinned: boolean,
): Promise<{
  updated: boolean;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number;
}> {
  const now = Date.now();
  const patchExpr = pinned
    ? `COALESCE(transport_config, '{}'::jsonb) || '{"pinned":true}'::jsonb`
    : `COALESCE(transport_config, '{}'::jsonb) - 'pinned'`;
  if (typeof db.queryOne === 'function') {
    const row = await db.queryOne<{ updated_at?: number | string; transport_config?: unknown }>(
      `UPDATE sub_sessions
          SET transport_config = ${patchExpr},
              updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $1)
        WHERE id = $2 AND server_id = $3
        RETURNING updated_at, transport_config`,
      [now, id, serverId],
    );
    if (!row) return { updated: false };
    const transportConfigVersion = parseCommittedRowVersion(row.updated_at);
    const raw = row.transport_config;
    let parsed: Record<string, unknown> | null = null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = Object.keys(raw as Record<string, unknown>).length > 0 ? (raw as Record<string, unknown>) : null;
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length > 0) {
          parsed = obj as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
    }
    return {
      updated: true,
      transportConfig: parsed,
      ...(transportConfigVersion !== undefined ? { transportConfigVersion } : {}),
    };
  }
  const res = await db.execute(
    `UPDATE sub_sessions
        SET transport_config = ${patchExpr},
            updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $1)
      WHERE id = $2 AND server_id = $3`,
    [now, id, serverId],
  );
  return { updated: (res.changes ?? 0) > 0 };
}

export async function reorderSubSessions(db: Database, serverId: string, ids: string[]): Promise<void> {
  const now = Date.now();
  for (let i = 0; i < ids.length; i++) {
    await db.execute(
      'UPDATE sub_sessions SET sort_order = $1, updated_at = GREATEST(COALESCE(updated_at, 0) + 1, $2) WHERE id = $3 AND server_id = $4',
      [i, now, ids[i], serverId],
    );
  }
}

export async function deleteSubSession(db: Database, id: string, serverId: string): Promise<void> {
  await db.execute('DELETE FROM sub_sessions WHERE id = $1 AND server_id = $2', [id, serverId]);
}

export interface SessionQuotaPersistItem {
  key: string;
  quotaLabel: string | null;
  quotaUsageLabel: string | null;
  quotaMeta: ProviderQuotaMeta | null;
  quotaUpdatedAt: number;
  expectedAgentType?: string | null;
  expectedSwitchVersion?: number | null;
  usageLabelOnly?: boolean;
  partialExpiredGuard?: boolean;
}

export async function updateEntityQuotaUsageLabelOnlyBatch(
  db: Database,
  table: 'sessions' | 'sub_sessions',
  serverId: string,
  items: readonly SessionQuotaPersistItem[],
): Promise<void> {
  if (items.length === 0) return;
  const keyCol = table === 'sessions' ? 'name' : 'id';
  const agentCol = table === 'sessions' ? 'agent_type' : 'type';
  const params: unknown[] = [serverId];
  const tuples: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const base = 1 + i * 3;
    tuples.push(`($${base + 1}::text, $${base + 2}::text, $${base + 3}::text)`);
    params.push(item.key, item.quotaUsageLabel, item.expectedAgentType ?? null);
  }
  const sql = `UPDATE ${table} AS t
     SET quota_usage_label = v.quota_usage_label
    FROM (VALUES ${tuples.join(', ')}) AS v(entity_key, quota_usage_label, expected_agent_type)
   WHERE t.server_id = $1
     AND t.${keyCol} = v.entity_key
     AND (v.expected_agent_type IS NULL OR t.${agentCol} = v.expected_agent_type)
     AND t.quota_usage_label IS DISTINCT FROM v.quota_usage_label`;
  if (typeof db.query === 'function') {
    await db.query(sql, params);
  } else {
    await db.execute(sql, params);
  }
}

async function updateEntityQuotaBatch(
  db: Database,
  table: 'sessions' | 'sub_sessions',
  serverId: string,
  entries: readonly SessionQuotaPersistItem[],
  committedWatermarks?: Map<string, number>,
): Promise<Set<string> | null> {
  if (entries.length === 0) return new Set();
  const deduped = new Map<string, SessionQuotaPersistItem>();
  for (const entry of entries) {
    if (!entry.key) continue;
    deduped.set(entry.key, entry);
  }
  const allItems = [...deduped.values()];
  if (allItems.length === 0) return new Set();

  const keyCol = table === 'sessions' ? 'name' : 'id';
  const agentCol = table === 'sessions' ? 'agent_type' : 'type';
  const usageLabelOnlyItems: SessionQuotaPersistItem[] = [];
  const guardedItems: SessionQuotaPersistItem[] = [];
  const unguardedItems: SessionQuotaPersistItem[] = [];

  for (const item of allItems) {
    if (item.usageLabelOnly) {
      usageLabelOnlyItems.push(item);
    } else if (item.quotaMeta !== null && item.expectedSwitchVersion == null) {
      // Uniformly guard all structured window writes (old or new daemon, partial or full)
      // against replacing an active DB row with an older cycle or pruned same-cycle snapshot.
      guardedItems.push(item);
    } else {
      unguardedItems.push(item);
    }
  }

  const runWindowBatch = async (execDb: Database): Promise<Set<string> | null> => {
    const itemsToWrite: Array<{ item: SessionQuotaPersistItem; expectedExistingUpdatedAt?: number | null; checkExistingTs: boolean }> =
      unguardedItems.map((item) => ({ item, checkExistingTs: false }));
    const localUsageOnly: SessionQuotaPersistItem[] = [];

    if (guardedItems.length > 0 && typeof execDb.query === 'function') {
      const placeholders = guardedItems.map((_, idx) => `$${idx + 2}`).join(', ');
      const lockClause = typeof execDb.transaction === 'function' ? ' FOR UPDATE' : '';
      const existingRows = await execDb.query<{
        entity_key?: unknown;
        quota_meta?: unknown;
        quota_usage_label?: unknown;
        quota_updated_at?: unknown;
      }>(
        `SELECT ${keyCol} AS entity_key, quota_meta, quota_usage_label, quota_updated_at FROM ${table} WHERE server_id = $1 AND ${keyCol} IN (${placeholders}) ORDER BY ${keyCol}${lockClause}`,
        [serverId, ...guardedItems.map((i) => i.key)],
      );
      const existingByKey = new Map<string, {
        quota_meta?: unknown;
        quota_usage_label?: unknown;
        quota_updated_at?: unknown;
      }>();
      for (const row of existingRows) {
        if (typeof row?.entity_key === 'string') existingByKey.set(row.entity_key, row);
      }
      for (const item of guardedItems) {
        const existing = existingByKey.get(item.key);
        if (!existing) {
          itemsToWrite.push({ item, checkExistingTs: false });
          continue;
        }
        const canReplace = shouldReplaceActiveQuotaSnapshot(
          existing.quota_meta,
          item.quotaMeta,
          { isPartialOrPruned: Boolean(item.partialExpiredGuard) },
        );
        if (canReplace) {
          const existingTsRaw = existing.quota_updated_at;
          const existingTs = existingTsRaw == null ? null : Number(existingTsRaw);
          itemsToWrite.push({
            item,
            expectedExistingUpdatedAt: Number.isFinite(existingTs) ? existingTs : null,
            checkExistingTs: true,
          });
        } else if (item.quotaUsageLabel !== null && item.quotaUsageLabel !== (existing.quota_usage_label ?? null)) {
          localUsageOnly.push({ ...item, usageLabelOnly: true });
        }
      }
    } else if (guardedItems.length > 0) {
      // Fallback when only execute() is available: never let partial/pruned frames overwrite active windows.
      for (const item of guardedItems) {
        if (item.partialExpiredGuard) {
          if (item.quotaUsageLabel !== null) localUsageOnly.push({ ...item, usageLabelOnly: true });
        } else {
          itemsToWrite.push({ item, checkExistingTs: false });
        }
      }
    }

    const combinedUsageOnly = [...usageLabelOnlyItems, ...localUsageOnly];
    if (combinedUsageOnly.length > 0) {
      await updateEntityQuotaUsageLabelOnlyBatch(execDb, table, serverId, combinedUsageOnly);
    }
    if (itemsToWrite.length === 0) return new Set();

    const params: unknown[] = [serverId];
    const tuples: string[] = [];
    for (let i = 0; i < itemsToWrite.length; i += 1) {
      const { item, expectedExistingUpdatedAt, checkExistingTs } = itemsToWrite[i]!;
      const base = 1 + i * 9;
      tuples.push(
        `($${base + 1}::text, $${base + 2}::text, $${base + 3}::text, $${base + 4}::jsonb, $${base + 5}::bigint, $${base + 6}::text, $${base + 7}::bigint, $${base + 8}::boolean, $${base + 9}::bigint)`,
      );
      params.push(
        item.key,
        item.quotaLabel,
        item.quotaUsageLabel,
        item.quotaMeta == null ? null : JSON.stringify(item.quotaMeta),
        item.quotaUpdatedAt,
        item.expectedAgentType ?? null,
        item.expectedSwitchVersion ?? null,
        checkExistingTs,
        checkExistingTs ? (expectedExistingUpdatedAt ?? null) : null,
      );
    }
    const baseSql = `UPDATE ${table} AS t
     SET quota_label = v.quota_label,
         quota_usage_label = v.quota_usage_label,
         quota_meta = v.quota_meta,
         quota_updated_at = GREATEST(
           v.quota_updated_at,
           COALESCE(v.expected_switch_version + 1, 0),
           CASE
             WHEN t.quota_switch_version IS NOT NULL AND t.quota_updated_at = v.quota_updated_at
             THEN t.quota_updated_at + 1
             ELSE 0
           END
         ),
         quota_switch_version = NULL
    FROM (VALUES ${tuples.join(', ')}) AS v(entity_key, quota_label, quota_usage_label, quota_meta, quota_updated_at, expected_agent_type, expected_switch_version, check_existing_ts, expected_existing_updated_at)
   WHERE t.server_id = $1
     AND t.${keyCol} = v.entity_key
     AND (NOT v.check_existing_ts OR t.quota_updated_at IS NOT DISTINCT FROM v.expected_existing_updated_at)
     AND (
       t.quota_updated_at IS NULL
       OR t.quota_updated_at < v.quota_updated_at
       OR (
         t.quota_label IS NULL
         AND t.quota_usage_label IS NULL
         AND t.quota_meta IS NULL
         AND t.quota_switch_version IS NOT NULL
         AND (
           (
             v.expected_switch_version IS NOT NULL
             AND t.quota_updated_at = v.expected_switch_version
             AND t.quota_switch_version = v.expected_switch_version
           )
           OR (
             v.expected_agent_type IS NOT NULL
             AND t.quota_updated_at = v.quota_updated_at
             AND t.quota_switch_version = v.quota_updated_at
           )
         )
       )
     )
     AND (v.expected_agent_type IS NULL OR t.${agentCol} = v.expected_agent_type)`;

    if (typeof execDb.query === 'function') {
      const rows = await execDb.query<{ entity_key?: unknown; quota_updated_at?: unknown }>(
        `${baseSql} RETURNING t.${keyCol} AS entity_key, t.quota_updated_at AS quota_updated_at`,
        params,
      );
      const updatedKeys = new Set<string>();
      for (const row of rows) {
        if (typeof row?.entity_key === 'string' && row.entity_key) {
          updatedKeys.add(row.entity_key);
          if (committedWatermarks) {
            const committedTs = Number(row.quota_updated_at);
            if (Number.isFinite(committedTs)) {
              committedWatermarks.set(row.entity_key, committedTs);
            }
          }
        }
      }
      return updatedKeys;
    }

    await execDb.execute(baseSql, params);
    return null;
  };

  if (guardedItems.length > 0 && typeof db.transaction === 'function') {
    return db.transaction((tx) => runWindowBatch(tx));
  }
  return runWindowBatch(db);
}

export function updateSessionsQuotaBatch(
  db: Database,
  serverId: string,
  entries: readonly SessionQuotaPersistItem[],
  committedWatermarks?: Map<string, number>,
): Promise<Set<string> | null> {
  return updateEntityQuotaBatch(db, 'sessions', serverId, entries, committedWatermarks);
}

export function updateSubSessionsQuotaBatch(
  db: Database,
  serverId: string,
  entries: readonly SessionQuotaPersistItem[],
  committedWatermarks?: Map<string, number>,
): Promise<Set<string> | null> {
  return updateEntityQuotaBatch(db, 'sub_sessions', serverId, entries, committedWatermarks);
}

// ── User preferences ──────────────────────────────────────────────────────

export async function getUserPref(db: Database, userId: string, key: string): Promise<string | null> {
  const row = await db.queryOne<{ value: string }>(
    'SELECT value FROM user_preferences WHERE user_id = $1 AND key = $2',
    [userId, key],
  );
  return row?.value ?? null;
}

export async function setUserPref(db: Database, userId: string, key: string, value: string): Promise<void> {
  // The route serializes `value`; old clients put a JSON-string envelope inside
  // it, while others send an object. Plain scalar preferences keep their API.
  const parseStored = (raw: string) => {
    try { return parseSyncedPreference(JSON.parse(raw)); } catch { return null; }
  };
  const incoming = parseStored(value);
  const write = async (tx: Database) => {
    await tx.execute(
      'INSERT INTO user_preferences (user_id, key, value, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [userId, key, value, Date.now()],
    );
  };
  if (!incoming) { await write(db); return; }
  await db.transaction(async (tx) => {
    // Lock even an absent row: SELECT FOR UPDATE alone races on first insert.
    // Transaction-scoped and database-backed, so concurrent pods agree too.
    await tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([userId, key])]);
    const raw = await getUserPref(tx, userId, key);
    const current = raw === null ? null : parseStored(raw);
    if (current && current.t >= incoming.t) return; // server wins existing ties
    await write(tx);
  });
}

export async function deleteUserPref(db: Database, userId: string, key: string): Promise<void> {
  await db.execute('DELETE FROM user_preferences WHERE user_id = $1 AND key = $2', [userId, key]);
}

// ── Discussions ───────────────────────────────────────────────────────────

export interface DbDiscussion {
  id: string;
  server_id: string;
  topic: string;
  state: string;
  max_rounds: number;
  current_round: number;
  total_rounds: number;
  completed_hops: number;
  total_hops: number;
  current_speaker: string | null;
  participants: string | null;
  file_path: string | null;
  conclusion: string | null;
  file_content: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface DbDiscussionRound {
  id: string;
  discussion_id: string;
  server_id: string;
  round: number;
  speaker_role: string;
  speaker_agent: string;
  speaker_model: string | null;
  response: string;
  created_at: number;
}

export async function getDiscussionsByServer(db: Database, serverId: string): Promise<DbDiscussion[]> {
  return db.query<DbDiscussion>(
    'SELECT * FROM discussions WHERE server_id = $1 ORDER BY created_at DESC LIMIT 50',
    [serverId],
  );
}

export async function getDiscussionById(db: Database, id: string, serverId: string): Promise<DbDiscussion | null> {
  return db.queryOne<DbDiscussion>('SELECT * FROM discussions WHERE id = $1 AND server_id = $2', [id, serverId]);
}

export async function upsertDiscussion(
  db: Database,
  d: {
    id: string;
    serverId: string;
    topic: string;
    state: string;
    maxRounds: number;
    currentRound?: number;
    totalRounds?: number;
    completedHops?: number;
    totalHops?: number;
    currentSpeaker?: string | null;
    participants?: string | null;
    filePath?: string | null;
    conclusion?: string | null;
    fileContent?: string | null;
    error?: string | null;
    startedAt: number;
    finishedAt?: number | null;
  },
): Promise<void> {
  const now = Date.now();
  await db.execute(
    `INSERT INTO discussions (id, server_id, topic, state, max_rounds, current_round, total_rounds, completed_hops, total_hops, current_speaker, participants, file_path, conclusion, file_content, error, started_at, finished_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT(id, server_id) DO UPDATE SET
       state = excluded.state,
       current_round = excluded.current_round,
       total_rounds = excluded.total_rounds,
       completed_hops = excluded.completed_hops,
       total_hops = excluded.total_hops,
       current_speaker = excluded.current_speaker,
       participants = excluded.participants,
       file_path = excluded.file_path,
       conclusion = excluded.conclusion,
       file_content = excluded.file_content,
       error = excluded.error,
       finished_at = excluded.finished_at,
       updated_at = excluded.updated_at`,
    [
      d.id, d.serverId, d.topic, d.state, d.maxRounds,
      d.currentRound ?? 0, d.totalRounds ?? 1, d.completedHops ?? 0, d.totalHops ?? 0,
      d.currentSpeaker ?? null, d.participants ?? null,
      d.filePath ?? null, d.conclusion ?? null, d.fileContent ?? null, d.error ?? null,
      d.startedAt, d.finishedAt ?? null, now, now,
    ],
  );
}

export async function insertDiscussionRound(
  db: Database,
  r: {
    id: string;
    discussionId: string;
    serverId: string;
    round: number;
    speakerRole: string;
    speakerAgent: string;
    speakerModel?: string | null;
    response: string;
  },
): Promise<void> {
  await db.execute(
    'INSERT INTO discussion_rounds (id, discussion_id, server_id, round, speaker_role, speaker_agent, speaker_model, response, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [r.id, r.discussionId, r.serverId, r.round, r.speakerRole, r.speakerAgent, r.speakerModel ?? null, r.response, Date.now()],
  );
}

export async function getDiscussionRounds(db: Database, discussionId: string, serverId: string): Promise<DbDiscussionRound[]> {
  return db.query<DbDiscussionRound>(
    'SELECT * FROM discussion_rounds WHERE discussion_id = $1 AND server_id = $2 ORDER BY round, created_at',
    [discussionId, serverId],
  );
}

// ── P2P orchestration runs ────────────────────────────────────────────────

export interface DbOrchestrationRun {
  id: string;
  discussion_id: string;
  server_id: string;
  main_session: string;
  initiator_session: string;
  current_target_session: string | null;
  final_return_session: string;
  remaining_targets: string; // JSON
  mode_key: string;
  status: string;
  request_message_id: string | null;
  callback_message_id: string | null;
  context_ref: string; // JSON
  timeout_ms: number;
  result_summary: string | null;
  error: string | null;
  progress_snapshot: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  scope_kind?: ShareTarget['kind'] | null;
  scope_server_id?: string | null;
  scope_session_name?: string | null;
  scope_sub_session_id?: string | null;
  created_by_user_id?: string | null;
  authorization_snapshot?: ShareAuthorizationSnapshot | string | null;
  primary_share_id?: string | null;
  covering_share_ids?: string[] | string | null;
  visible_after_ms?: number | null;
  history_cutoff_at_ms?: number | null;
  share_target_snapshot?: ShareTarget | string | null;
}

export async function upsertOrchestrationRun(db: Database, r: DbOrchestrationRun): Promise<void> {
  await db.execute(`
    INSERT INTO discussion_orchestration_runs
      (id, discussion_id, server_id, main_session, initiator_session, current_target_session, final_return_session,
       remaining_targets, mode_key, status, request_message_id, callback_message_id, context_ref, timeout_ms,
       result_summary, error, progress_snapshot, created_at, updated_at, completed_at,
       scope_kind, scope_server_id, scope_session_name, scope_sub_session_id, created_by_user_id,
       authorization_snapshot, primary_share_id, covering_share_ids, visible_after_ms,
       history_cutoff_at_ms, share_target_snapshot)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13::jsonb, $14, $15, $16, $17::jsonb, $18, $19, $20,
            $21, $22, $23, $24, $25, $26::jsonb, $27, $28::jsonb, $29, $30, $31::jsonb)
    ON CONFLICT (id, server_id) DO UPDATE SET
      current_target_session = EXCLUDED.current_target_session,
      remaining_targets = EXCLUDED.remaining_targets,
      status = EXCLUDED.status,
      callback_message_id = EXCLUDED.callback_message_id,
      result_summary = EXCLUDED.result_summary,
      error = EXCLUDED.error,
      progress_snapshot = EXCLUDED.progress_snapshot,
      updated_at = EXCLUDED.updated_at,
      completed_at = EXCLUDED.completed_at,
      scope_kind = COALESCE(EXCLUDED.scope_kind, discussion_orchestration_runs.scope_kind),
      scope_server_id = COALESCE(EXCLUDED.scope_server_id, discussion_orchestration_runs.scope_server_id),
      scope_session_name = COALESCE(EXCLUDED.scope_session_name, discussion_orchestration_runs.scope_session_name),
      scope_sub_session_id = COALESCE(EXCLUDED.scope_sub_session_id, discussion_orchestration_runs.scope_sub_session_id),
      created_by_user_id = COALESCE(EXCLUDED.created_by_user_id, discussion_orchestration_runs.created_by_user_id),
      authorization_snapshot = COALESCE(EXCLUDED.authorization_snapshot, discussion_orchestration_runs.authorization_snapshot),
      primary_share_id = COALESCE(EXCLUDED.primary_share_id, discussion_orchestration_runs.primary_share_id),
      covering_share_ids = CASE
        WHEN EXCLUDED.scope_kind IS NULL
          AND EXCLUDED.authorization_snapshot IS NULL
          AND EXCLUDED.primary_share_id IS NULL
        THEN discussion_orchestration_runs.covering_share_ids
        ELSE EXCLUDED.covering_share_ids
      END,
      visible_after_ms = COALESCE(EXCLUDED.visible_after_ms, discussion_orchestration_runs.visible_after_ms),
      history_cutoff_at_ms = COALESCE(EXCLUDED.history_cutoff_at_ms, discussion_orchestration_runs.history_cutoff_at_ms),
      share_target_snapshot = COALESCE(EXCLUDED.share_target_snapshot, discussion_orchestration_runs.share_target_snapshot)
  `, [
    r.id, r.discussion_id, r.server_id, r.main_session, r.initiator_session, r.current_target_session, r.final_return_session,
    r.remaining_targets, r.mode_key, r.status, r.request_message_id, r.callback_message_id, r.context_ref, r.timeout_ms,
    r.result_summary, r.error, r.progress_snapshot, r.created_at, r.updated_at, r.completed_at,
    r.scope_kind ?? null,
    r.scope_server_id ?? null,
    r.scope_session_name ?? null,
    r.scope_sub_session_id ?? null,
    r.created_by_user_id ?? null,
    r.authorization_snapshot == null ? null : JSON.stringify(r.authorization_snapshot),
    r.primary_share_id ?? null,
    r.covering_share_ids == null ? JSON.stringify([]) : JSON.stringify(r.covering_share_ids),
    r.visible_after_ms ?? null,
    r.history_cutoff_at_ms ?? null,
    r.share_target_snapshot == null ? null : JSON.stringify(r.share_target_snapshot),
  ]);
}

export async function getOrchestrationRunsByDiscussion(db: Database, discussionId: string, serverId: string): Promise<DbOrchestrationRun[]> {
  return db.query<DbOrchestrationRun>(
    'SELECT * FROM discussion_orchestration_runs WHERE discussion_id = $1 AND server_id = $2 ORDER BY created_at DESC',
    [discussionId, serverId],
  );
}

export async function getOrchestrationRunById(db: Database, id: string, serverId: string): Promise<DbOrchestrationRun | null> {
  return db.queryOne<DbOrchestrationRun>('SELECT * FROM discussion_orchestration_runs WHERE id = $1 AND server_id = $2', [id, serverId]);
}

export async function getActiveOrchestrationRuns(db: Database, serverId: string): Promise<DbOrchestrationRun[]> {
  return db.query<DbOrchestrationRun>(
    "SELECT * FROM discussion_orchestration_runs WHERE server_id = $1 AND status IN ('dispatched','running','awaiting_next_hop','queued')",
    [serverId],
  );
}

export async function getRecentOrchestrationRuns(db: Database, serverId: string, limit = 50): Promise<DbOrchestrationRun[]> {
  return db.query<DbOrchestrationRun>(
    'SELECT * FROM discussion_orchestration_runs WHERE server_id = $1 ORDER BY updated_at DESC LIMIT $2',
    [serverId, limit],
  );
}

export async function getShareScopedOrchestrationRunsByDiscussion(db: Database, discussionId: string, serverId: string): Promise<DbOrchestrationRun[]> {
  return db.query<DbOrchestrationRun>(
    'SELECT * FROM discussion_orchestration_runs WHERE discussion_id = $1 AND server_id = $2 AND scope_kind IS NOT NULL ORDER BY created_at DESC',
    [discussionId, serverId],
  );
}

export async function getShareScopedRecentOrchestrationRuns(db: Database, serverId: string, limit = 50): Promise<DbOrchestrationRun[]> {
  return db.query<DbOrchestrationRun>(
    'SELECT * FROM discussion_orchestration_runs WHERE server_id = $1 AND scope_kind IS NOT NULL ORDER BY updated_at DESC LIMIT $2',
    [serverId, limit],
  );
}

export async function getShareScopedOrchestrationRunById(db: Database, id: string, serverId: string): Promise<DbOrchestrationRun | null> {
  return db.queryOne<DbOrchestrationRun>(
    'SELECT * FROM discussion_orchestration_runs WHERE id = $1 AND server_id = $2 AND scope_kind IS NOT NULL',
    [id, serverId],
  );
}

export interface DbDiscussionComment {
  id: string;
  server_id: string;
  thread_id: string | null;
  scope_kind: ShareTarget['kind'];
  scope_server_id: string;
  scope_session_name: string | null;
  scope_sub_session_id: string | null;
  created_by_user_id: string;
  actor_envelope: SharedActorEnvelope | string;
  authorization_snapshot: ShareAuthorizationSnapshot | string;
  primary_share_id: string | null;
  covering_share_ids: string[] | string;
  visible_after_ms: number;
  history_cutoff_at_ms: number;
  body: string;
  created_at: number;
}

export async function insertDiscussionComment(db: Database, params: {
  id: string;
  serverId: string;
  threadId?: string | null;
  scope: ShareTarget;
  createdByUserId: string;
  actorEnvelope: SharedActorEnvelope;
  authorizationSnapshot: ShareAuthorizationSnapshot;
  body: string;
  createdAt: number;
}): Promise<DbDiscussionComment> {
  await db.execute(
    `INSERT INTO discussion_comments (
       id, server_id, thread_id, scope_kind, scope_server_id, scope_session_name,
       scope_sub_session_id, created_by_user_id, actor_envelope, authorization_snapshot,
       primary_share_id, covering_share_ids, visible_after_ms, history_cutoff_at_ms,
       body, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12::jsonb, $13, $14, $15, $16)`,
    [
      params.id,
      params.serverId,
      params.threadId ?? null,
      params.scope.kind,
      params.scope.serverId,
      params.scope.kind === 'main' ? params.scope.sessionName : null,
      params.scope.kind === 'subsession' ? params.scope.subSessionId : null,
      params.createdByUserId,
      JSON.stringify(params.actorEnvelope),
      JSON.stringify(params.authorizationSnapshot),
      params.authorizationSnapshot.primaryShareId,
      JSON.stringify(params.authorizationSnapshot.coveringShareIds),
      params.createdAt,
      params.authorizationSnapshot.historyCutoffAt,
      params.body,
      params.createdAt,
    ],
  );
  const row = await db.queryOne<DbDiscussionComment>(
    'SELECT * FROM discussion_comments WHERE id = $1 AND server_id = $2',
    [params.id, params.serverId],
  );
  if (!row) throw new Error('discussion_comment_insert_failed');
  return row;
}

export async function getDiscussionCommentsByThread(db: Database, serverId: string, threadId: string): Promise<DbDiscussionComment[]> {
  return db.query<DbDiscussionComment>(
    'SELECT * FROM discussion_comments WHERE server_id = $1 AND thread_id = $2 ORDER BY created_at ASC',
    [serverId, threadId],
  );
}

export async function getDiscussionCommentsByScope(db: Database, serverId: string, scope: ShareTarget): Promise<DbDiscussionComment[]> {
  const scopeSessionName = scope.kind === 'main' ? scope.sessionName : null;
  const scopeSubSessionId = scope.kind === 'subsession' ? scope.subSessionId : null;
  return db.query<DbDiscussionComment>(
    `SELECT *
       FROM discussion_comments
      WHERE server_id = $1
        AND scope_kind = $2
        AND scope_server_id = $3
        AND ($4::text IS NULL OR scope_session_name = $4)
        AND ($5::text IS NULL OR scope_sub_session_id = $5)
      ORDER BY created_at ASC`,
    [serverId, scope.kind, scope.serverId, scopeSessionName, scopeSubSessionId],
  );
}

// ── Audit log ─────────────────────────────────────────────────────────────

export async function writeAuditLog(
  db: Database,
  id: string,
  userId: string,
  serverId: string | null,
  action: string,
  details: unknown,
  ipAddress: string,
): Promise<void> {
  await db.execute(
    'INSERT INTO audit_log (id, user_id, server_id, action, details, ip, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, userId, serverId, action, JSON.stringify(details), ipAddress, Date.now()],
  );
}

/** Run `fn` inside a database transaction when supported, falling back to direct execution on minimal unit-test mocks. */
export async function withTransaction<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  return typeof (db as { transaction?: Database['transaction'] }).transaction === 'function'
    ? db.transaction(fn)
    : fn(db);
}

export interface ControlledNodeTargetGroupRolloutStatus {
  targetGroupRedeemReady: boolean;
  effectiveReady: boolean;
  updatedAt: number;
  activeGroupedTickets: number;
}

export interface SetControlledNodeTargetGroupRolloutResult extends ControlledNodeTargetGroupRolloutStatus {
  revokedGroupedTickets: number;
}

/**
 * Shared rollout gate for grouped controlled-node enrollment tickets (`target_team_id`).
 *
 * Precedence:
 * 1. Explicit kill-switch `CONTROLLED_NODE_TARGET_GROUP_ENABLED=false|0` -> always false.
 * 2. DB row `target_group_redeem_ready = TRUE` -> true across all upgraded replicas.
 * 3. Untouched migration row (`updated_at = 0` or missing row) when `CONTROLLED_NODE_TARGET_GROUP_ENABLED`
 *    is unset / `'true'` / `'1'` (defaults to `'true'`) -> true out-of-the-box for default deploys.
 * 4. Explicit rollback (`target_group_redeem_ready = FALSE` with `updated_at > 0`) -> false even when
 *    `CONTROLLED_NODE_TARGET_GROUP_ENABLED` is unset or `'true'`.
 */
export async function isControlledNodeTargetGroupRedeemReady(
  db: Database,
  env?: { CONTROLLED_NODE_TARGET_GROUP_ENABLED?: string },
  options?: { lockForShare?: boolean },
): Promise<boolean> {
  const flag = env?.CONTROLLED_NODE_TARGET_GROUP_ENABLED?.trim().toLowerCase();
  if (flag === 'false' || flag === '0') return false;
  const sql = options?.lockForShare
    ? 'SELECT target_group_redeem_ready, updated_at FROM controlled_node_rollout_state WHERE id = 1 FOR SHARE'
    : 'SELECT target_group_redeem_ready, updated_at FROM controlled_node_rollout_state WHERE id = 1';
  const row = await db.queryOne<{ target_group_redeem_ready: boolean; updated_at: number | string }>(sql);
  if (row?.target_group_redeem_ready === true) return true;
  if (Number(row?.updated_at ?? 0) === 0) {
    return true;
  }
  return false;
}

export async function getControlledNodeTargetGroupRolloutStatus(
  db: Database,
  env?: { CONTROLLED_NODE_TARGET_GROUP_ENABLED?: string },
): Promise<ControlledNodeTargetGroupRolloutStatus> {
  const row = await db.queryOne<{ target_group_redeem_ready: boolean; updated_at: number | string }>(
    'SELECT target_group_redeem_ready, updated_at FROM controlled_node_rollout_state WHERE id = 1',
  );
  const countRow = await db.queryOne<{ count: number | string }>(
    `SELECT COUNT(*)::int AS count
       FROM controlled_node_enrollments_v2
      WHERE target_team_id IS NOT NULL
        AND revoked_at IS NULL`,
  );
  const effectiveReady = await isControlledNodeTargetGroupRedeemReady(db, env);
  return {
    targetGroupRedeemReady: row?.target_group_redeem_ready === true,
    effectiveReady,
    updatedAt: Number(row?.updated_at ?? 0),
    activeGroupedTickets: Number(countRow?.count ?? 0),
  };
}

export async function setControlledNodeTargetGroupRolloutState(
  db: Database,
  params: {
    ready: boolean;
    revokeGroupedTickets?: boolean;
    ifUninitialized?: boolean;
    now?: number;
    env?: { CONTROLLED_NODE_TARGET_GROUP_ENABLED?: string };
  },
): Promise<SetControlledNodeTargetGroupRolloutResult> {
  // Always record updated_at >= 1 so an explicit enable/rollback distinguishes operator
  // intent from the untouched migration 135 default row (updated_at = 0).
  const now = Math.max(1, params.now ?? Date.now());
  return withTransaction(db, async (tx) => {
    if (params.ifUninitialized) {
      await tx.execute(
        `INSERT INTO controlled_node_rollout_state (id, target_group_redeem_ready, updated_at)
         VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE
           SET target_group_redeem_ready = EXCLUDED.target_group_redeem_ready,
               updated_at = EXCLUDED.updated_at
           WHERE controlled_node_rollout_state.updated_at = 0`,
        [params.ready, now],
      );
    } else {
      await tx.execute(
        `INSERT INTO controlled_node_rollout_state (id, target_group_redeem_ready, updated_at)
         VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE
           SET target_group_redeem_ready = EXCLUDED.target_group_redeem_ready,
               updated_at = EXCLUDED.updated_at`,
        [params.ready, now],
      );
    }
    let revokedGroupedTickets = 0;
    if (!params.ready && params.revokeGroupedTickets) {
      const revoked = await tx.query<{ id: string }>(
        `UPDATE controlled_node_enrollments_v2
            SET revoked_at = $1
          WHERE target_team_id IS NOT NULL
            AND revoked_at IS NULL
          RETURNING id`,
        [now],
      );
      revokedGroupedTickets = revoked.length;
    }
    const status = await getControlledNodeTargetGroupRolloutStatus(tx, params.env);
    return {
      ...status,
      revokedGroupedTickets,
    };
  });
}

export async function setControlledNodeTargetGroupRedeemReady(
  db: Database,
  ready: boolean,
  now = Date.now(),
): Promise<void> {
  await setControlledNodeTargetGroupRolloutState(db, { ready, now });
}
