import path from 'node:path';
import type { verifyAuthenticationResponse as VerifyAuthenticationResponse } from '@simplewebauthn/server';
import type { Database } from './client.js';
import { seedNewUserDefaultPreferences } from './queries.js';
import { randomHex, sha256Hex } from '../security/crypto.js';
import type { EffectiveTeamMembership, EnterprisePolicyDecision } from '../enterprise-contract.js';
import {
  assertEnterpriseSchemaGuardInTx,
  getLoadedEnterpriseServerPlugin,
  withEnterpriseGuardedTransaction,
} from '../enterprise-host.js';
import { resolveServerMembershipRole } from '../security/authorization.js';
import {
  isEffectiveTeamMembershipPluginActive,
  resolveEffectiveTeamIds,
  resolveEffectiveTeamMemberships,
} from '../security/effective-team-membership.js';
import { USER_STATUS, isUserStatusActive } from '../../../shared/user-status.js';

/**
 * Tracks `(shareId, accessCodeHash, deviceTokenHash) -> expiresAt` for external links
 * that have passed mandatory PIN verification (`verifyAndBindExternalShareDevice`),
 * ensuring PIN-protected links cannot be bypassed even when `device_lock_enabled` is false.
 */
const VERIFIED_PIN_TOKEN_MAX_ENTRIES = 10_000;
const verifiedExternalPinTokens = new Map<string, number>();

function makeVerifiedPinKey(shareId: string, accessCodeHash: string, deviceTokenHash: string): string {
  return `${shareId}:${accessCodeHash}:${deviceTokenHash}`;
}

function sweepExpiredVerifiedExternalSharePins(now: number): void {
  for (const [key, exp] of verifiedExternalPinTokens) {
    if (exp <= now) {
      verifiedExternalPinTokens.delete(key);
    }
  }
}

export function recordVerifiedExternalSharePin(
  shareId: string,
  accessCodeHash: string,
  deviceToken: string,
  ttlMs = 30 * 24 * 3600 * 1000,
  now = Date.now(),
): void {
  const tokenHash = sha256Hex(deviceToken.trim());
  const key = makeVerifiedPinKey(shareId, accessCodeHash, tokenHash);
  sweepExpiredVerifiedExternalSharePins(now);
  if (ttlMs <= 0) {
    verifiedExternalPinTokens.delete(key);
    return;
  }
  verifiedExternalPinTokens.delete(key);
  while (verifiedExternalPinTokens.size >= VERIFIED_PIN_TOKEN_MAX_ENTRIES) {
    const oldestKey = verifiedExternalPinTokens.keys().next().value;
    if (oldestKey === undefined) break;
    verifiedExternalPinTokens.delete(oldestKey);
  }
  verifiedExternalPinTokens.set(key, now + ttlMs);
}

export function hasVerifiedExternalSharePin(
  shareId: string,
  accessCodeHash: string,
  deviceToken: string | null | undefined,
  now = Date.now(),
): boolean {
  const trimmed = deviceToken?.trim() ?? '';
  if (!trimmed) return false;
  // Also support self-verifying dpin_ tokens minted by verifyAndBindExternalShareDevice
  if (trimmed.startsWith('dpin_')) {
    const dot = trimmed.indexOf('.');
    if (dot > 5) {
      const nonce = trimmed.slice(5, dot);
      const sig = trimmed.slice(dot + 1);
      if (sig === sha256Hex(`doc-pin-proof:v1:${shareId}:${accessCodeHash}:${nonce}`)) {
        return true;
      }
    }
  }
  const key = makeVerifiedPinKey(shareId, accessCodeHash, sha256Hex(trimmed));
  const exp = verifiedExternalPinTokens.get(key);
  if (!exp) return false;
  if (exp <= now) {
    verifiedExternalPinTokens.delete(key);
    return false;
  }
  return true;
}

export function clearVerifiedExternalSharePinsForTests(): void {
  verifiedExternalPinTokens.clear();
}

export function getVerifiedExternalSharePinCacheSizeForTests(): number {
  return verifiedExternalPinTokens.size;
}

/**
 * Checks whether `userId` is a member of the team associated with `serverId`
 * (or the server's owner/admin/member via `machine_groups` or `servers.team_id`).
 * Used to restrict `target_user_id = '*'` (team-wide shares) to genuine members
 * of that server's team rather than arbitrary active accounts on the site.
 */
export async function isUserInServerTeam(
  db: Database,
  serverId: string,
  userId: string,
): Promise<boolean> {
  const memberRole = await resolveServerMembershipRole(db, serverId, userId);
  return memberRole !== 'none';
}

export const DOC_SHARE_TEAM_PREFIX = 'team:';

export function toTeamShareTargetUserId(teamId: string): string {
  return `${DOC_SHARE_TEAM_PREFIX}${teamId.trim()}`;
}

export function parseTeamShareTargetUserId(targetUserId: string): string | null {
  if (!targetUserId.startsWith(DOC_SHARE_TEAM_PREFIX)) return null;
  const teamId = targetUserId.slice(DOC_SHARE_TEAM_PREFIX.length).trim();
  return teamId ? teamId : null;
}

export type DocumentShareTargetKind = 'file' | 'folder';
export type DocumentShareMode = 'user' | 'team' | 'external_link' | 'magic_invite';
export type DocumentShareRole = 'viewer' | 'editor';

export interface ServerDocumentGroup {
  id: string;
  name: string;
  memberCount: number;
  boundToServer: boolean;
}

export interface DocumentShareRow {
  id: string;
  serverId: string;
  targetKind: DocumentShareTargetKind;
  targetPath: string;
  label: string | null;
  shareMode: DocumentShareMode;
  targetUserId: string;
  targetTeamId?: string | null;
  targetTeamName?: string | null;
  targetUsername?: string | null;
  targetDisplayName?: string | null;
  participantLabel: string | null;
  shareTokenHash: string | null;
  hasAccessCode: boolean;
  deviceLockEnabled: boolean;
  boundDeviceHash: string | null;
  isDeviceBound: boolean;
  redeemedByUserId: string | null;
  redeemedAt: number | null;
  role: DocumentShareRole;
  allowDownload: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

interface DbDocumentShareRow {
  id: string;
  server_id: string;
  target_kind: DocumentShareTargetKind;
  target_path: string;
  label: string | null;
  share_mode: DocumentShareMode;
  target_user_id: string;
  target_username?: string | null;
  target_display_name?: string | null;
  target_team_name?: string | null;
  participant_label: string | null;
  share_token_hash: string | null;
  access_code_hash: string | null;
  device_lock_enabled: boolean;
  bound_device_hash: string | null;
  redeemed_by_user_id: string | null;
  redeemed_at: number | null | string;
  role: DocumentShareRole;
  allow_download: boolean;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
  expires_at: number | null | string;
  revoked_at: number | null | string;
}

function toNum(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function mapDbRow(row: DbDocumentShareRow): DocumentShareRow {
  const targetTeamId = parseTeamShareTargetUserId(row.target_user_id);
  return {
    id: row.id,
    serverId: row.server_id,
    targetKind: row.target_kind,
    targetPath: row.target_path,
    label: row.label,
    shareMode: row.share_mode,
    targetUserId: row.target_user_id,
    targetTeamId,
    targetTeamName: row.target_team_name ?? null,
    targetUsername: row.target_username ?? null,
    targetDisplayName: row.target_display_name ?? null,
    participantLabel: row.participant_label,
    shareTokenHash: row.share_token_hash,
    hasAccessCode: Boolean(row.access_code_hash),
    deviceLockEnabled: Boolean(row.device_lock_enabled),
    boundDeviceHash: row.bound_device_hash,
    isDeviceBound: Boolean(row.bound_device_hash),
    redeemedByUserId: row.redeemed_by_user_id,
    redeemedAt: toNum(row.redeemed_at),
    role: row.role,
    allowDownload: Boolean(row.allow_download),
    createdBy: row.created_by,
    createdAt: toNum(row.created_at) ?? 0,
    updatedAt: toNum(row.updated_at) ?? 0,
    expiresAt: toNum(row.expires_at),
    revokedAt: toNum(row.revoked_at),
  };
}

/**
 * Normalize and validate a POSIX document/folder path.
 * Rejects non-absolute paths, null bytes, or any `..` traversal segment.
 */
export function normalizeDocumentSharePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (!trimmed.startsWith('/')) return null;

  const rawSegments = trimmed.split('/');
  if (rawSegments.some((seg) => seg === '..')) return null;

  const normalized = path.posix.normalize(trimmed);
  if (!normalized.startsWith('/') || normalized.includes('..')) return null;

  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Strictly checks whether `filePath` is equal to `folderPath` or inside `folderPath/`.
 * Prevents prefix collisions like `/team/doc` matching `/team/doc-secret`.
 */
export function isPathWithinSharedFolder(filePath: string, folderPath: string): boolean {
  const normFile = normalizeDocumentSharePath(filePath);
  const normFolder = normalizeDocumentSharePath(folderPath);
  if (!normFile || !normFolder) return false;
  if (normFile === normFolder) return true;
  const prefix = normFolder.endsWith('/') ? normFolder : `${normFolder}/`;
  return normFile.startsWith(prefix);
}

export function isActiveDocumentShare(
  row: { revokedAt?: number | null; expiresAt?: number | null },
  now = Date.now(),
): boolean {
  if (row.revokedAt !== null && row.revokedAt !== undefined) return false;
  if (row.expiresAt !== null && row.expiresAt !== undefined && row.expiresAt <= now) return false;
  return true;
}

export interface CreateDocumentShareInput {
  serverId: string;
  targetKind: DocumentShareTargetKind;
  targetPath: string;
  label?: string | null;
  shareMode: DocumentShareMode;
  /** Required for `user` mode; ignored for `team` (`*`), `external_link`, and `magic_invite`. */
  targetUserId?: string;
  /** Optional specific Controlled Node Group (`teams.id`) when `shareMode === 'team'`. */
  targetTeamId?: string | null;
  participantLabel?: string | null;
  accessCode?: string | null;
  deviceLockEnabled?: boolean;
  role: DocumentShareRole;
  allowDownload?: boolean;
  createdBy: string;
  expiresAt?: number | null;
  now?: number;
}

export interface CreateDocumentShareResult {
  share: DocumentShareRow;
  /** Raw token returned only at creation time for `external_link` and `magic_invite`. */
  rawShareToken: string | null;
}

export async function createDocumentShare(
  db: Database,
  input: CreateDocumentShareInput,
): Promise<CreateDocumentShareResult> {
  const normPath = normalizeDocumentSharePath(input.targetPath);
  if (!normPath) {
    throw new Error('invalid_target_path');
  }
  const now = input.now ?? Date.now();
  const id = `dsh_${randomHex(12)}`;
  const defaultLabel = path.posix.basename(normPath) || normPath;
  const label = input.label?.trim() || defaultLabel;
  const allowDownload = input.allowDownload ?? true;
  const deviceLockEnabled = Boolean(input.deviceLockEnabled);
  const accessCodeHash = input.accessCode?.trim() ? sha256Hex(input.accessCode.trim()) : null;

  let targetUserId: string;
  let rawShareToken: string | null = null;
  let shareTokenHash: string | null = null;

  if (input.shareMode === 'team') {
    const explicitTeamId = input.targetTeamId?.trim();
    if (explicitTeamId) {
      targetUserId = toTeamShareTargetUserId(explicitTeamId);
    } else if (input.targetUserId && parseTeamShareTargetUserId(input.targetUserId)) {
      targetUserId = toTeamShareTargetUserId(parseTeamShareTargetUserId(input.targetUserId)!);
    } else {
      targetUserId = '*';
    }
  } else if (input.shareMode === 'user') {
    const uid = input.targetUserId?.trim();
    if (!uid || uid === '*') throw new Error('invalid_target_user');
    targetUserId = uid;
  } else if (input.shareMode === 'external_link' || input.shareMode === 'magic_invite') {
    rawShareToken = randomHex(24);
    shareTokenHash = sha256Hex(rawShareToken);
    targetUserId = `ext:${id}`;
  } else {
    throw new Error('invalid_share_mode');
  }

  const row = await db.queryOne<DbDocumentShareRow>(
    `INSERT INTO document_shares (
       id, server_id, target_kind, target_path, label, share_mode, target_user_id,
       participant_label, share_token_hash, access_code_hash, device_lock_enabled,
       bound_device_hash, redeemed_by_user_id, redeemed_at,
       role, allow_download, created_by, created_at, updated_at, expires_at, revoked_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9, $10, $11,
       NULL, NULL, NULL,
       $12, $13, $14, $15, $15, $16, NULL
     )
     ON CONFLICT (server_id, target_path, target_user_id)
     DO UPDATE SET
       target_kind = EXCLUDED.target_kind,
       label = EXCLUDED.label,
       share_mode = EXCLUDED.share_mode,
       participant_label = EXCLUDED.participant_label,
       share_token_hash = EXCLUDED.share_token_hash,
       access_code_hash = EXCLUDED.access_code_hash,
       device_lock_enabled = EXCLUDED.device_lock_enabled,
       bound_device_hash = NULL,
       redeemed_by_user_id = NULL,
       redeemed_at = NULL,
       role = EXCLUDED.role,
       allow_download = EXCLUDED.allow_download,
       updated_at = EXCLUDED.updated_at,
       expires_at = EXCLUDED.expires_at,
       revoked_at = NULL
     RETURNING *`,
    [
      id,
      input.serverId,
      input.targetKind,
      normPath,
      label,
      input.shareMode,
      targetUserId,
      input.participantLabel?.trim() || null,
      shareTokenHash,
      accessCodeHash,
      deviceLockEnabled,
      input.role,
      allowDownload,
      input.createdBy,
      now,
      input.expiresAt ?? null,
    ],
  );

  if (!row) throw new Error('failed_to_create_document_share');
  return { share: mapDbRow(row), rawShareToken };
}

export async function getDocumentShareById(
  db: Database,
  shareId: string,
  serverId?: string,
): Promise<DocumentShareRow | null> {
  const row = serverId
    ? await db.queryOne<DbDocumentShareRow>(
        `SELECT ds.*, u.username AS target_username, u.display_name AS target_display_name
           FROM document_shares ds
           LEFT JOIN users u ON u.id = ds.target_user_id
          WHERE ds.id = $1 AND ds.server_id = $2`,
        [shareId, serverId],
      )
    : await db.queryOne<DbDocumentShareRow>(
        `SELECT ds.*, u.username AS target_username, u.display_name AS target_display_name
           FROM document_shares ds
           LEFT JOIN users u ON u.id = ds.target_user_id
          WHERE ds.id = $1`,
        [shareId],
      );
  return row ? mapDbRow(row) : null;
}

export async function getDocumentShareByToken(
  db: Database,
  rawToken: string,
): Promise<(DocumentShareRow & { accessCodeHash: string | null }) | null> {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  const tokenHash = sha256Hex(trimmed);
  const row = await db.queryOne<DbDocumentShareRow>(
    `SELECT ds.*, u.username AS target_username, u.display_name AS target_display_name
       FROM document_shares ds
       LEFT JOIN users u ON u.id = ds.target_user_id
      WHERE ds.share_token_hash = $1`,
    [tokenHash],
  );
  if (!row) return null;
  return {
    ...mapDbRow(row),
    accessCodeHash: row.access_code_hash,
  };
}

export async function listDocumentSharesForServer(
  db: Database,
  serverId: string,
  options?: { targetPath?: string; includeRevoked?: boolean },
): Promise<DocumentShareRow[]> {
  const params: unknown[] = [serverId];
  const clauses = ['ds.server_id = $1'];
  if (!options?.includeRevoked) {
    clauses.push('ds.revoked_at IS NULL');
  }
  if (options?.targetPath) {
    const norm = normalizeDocumentSharePath(options.targetPath);
    if (norm) {
      params.push(norm);
      clauses.push(`ds.target_path = $${params.length}`);
    }
  }
  const rows = await db.query<DbDocumentShareRow>(
    `SELECT ds.*, u.username AS target_username, u.display_name AS target_display_name
       FROM document_shares ds
       LEFT JOIN users u ON u.id = ds.target_user_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY ds.created_at DESC`,
    params,
  );
  return rows.map(mapDbRow);
}

async function resolveMembershipTeamNames(
  db: Database,
  memberships: readonly EffectiveTeamMembership[],
): Promise<Map<string, string>> {
  const teamNames = new Map<string, string>();
  const missingNameIds: string[] = [];
  for (const m of memberships) {
    if (!m.teamId) continue;
    if (m.teamName) {
      teamNames.set(m.teamId, m.teamName);
    } else if (!teamNames.has(m.teamId)) {
      teamNames.set(m.teamId, '');
      missingNameIds.push(m.teamId);
    }
  }
  if (missingNameIds.length > 0) {
    const teamRows = await db.query<{ id: string; name: string }>(
      'SELECT id, name FROM teams WHERE id = ANY($1::text[])',
      [missingNameIds],
    );
    for (const row of teamRows) {
      if (row?.id && row.name) teamNames.set(row.id, row.name);
    }
  }
  return teamNames;
}

export async function listServerDocumentGroups(
  db: Database,
  serverId: string,
  actorUserId: string,
): Promise<ServerDocumentGroup[]> {
  // Only global teams eligible for the caller are listed; machine_groups / legacy
  // servers.team_id only annotate boundToServer for eligible groups.
  let teamNames: Map<string, string>;
  if (isEffectiveTeamMembershipPluginActive()) {
    const memberships = await resolveEffectiveTeamMemberships(db, actorUserId);
    teamNames = await resolveMembershipTeamNames(db, memberships);
  } else {
    const managedTeams = await db.query<{ id: string; name: string }>(
      `SELECT t.id, t.name
         FROM teams t
        WHERE t.owner_id = $1
           OR EXISTS (
             SELECT 1 FROM team_members tm
              WHERE tm.team_id = t.id AND tm.user_id = $1
           )`,
      [actorUserId],
    );

    teamNames = new Map<string, string>();
    for (const row of managedTeams) {
      if (!row?.id) continue;
      teamNames.set(row.id, row.name);
    }
  }

  const teamIds = [...teamNames.keys()];
  if (teamIds.length === 0) return [];

  const [machineGroupTeams, legacyServerTeams, activeMemberRows] = await Promise.all([
    db.query<{ id: string; name: string }>(
      `SELECT t.id, t.name
         FROM machine_groups mg
         JOIN teams t ON t.id = mg.team_id
        WHERE mg.server_id = $1`,
      [serverId],
    ),
    db.query<{ id: string; name: string }>(
      `SELECT t.id, t.name
         FROM servers s
         JOIN teams t ON t.id = s.team_id
        WHERE s.id = $1 AND s.team_id IS NOT NULL`,
      [serverId],
    ),
    db.query<{ team_id: string; user_id: string }>(
      `SELECT tm.team_id, tm.user_id
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
        WHERE tm.team_id = ANY($1::text[])
          AND u.status = $2`,
      [teamIds, USER_STATUS.ACTIVE],
    ),
  ]);

  const boundIds = new Set<string>();
  for (const row of machineGroupTeams) {
    if (row?.id && teamNames.has(row.id)) {
      boundIds.add(row.id);
    }
  }
  for (const row of legacyServerTeams) {
    if (row?.id && teamNames.has(row.id)) {
      boundIds.add(row.id);
    }
  }

  const memberSets = new Map<string, Set<string>>();
  for (const row of activeMemberRows) {
    let set = memberSets.get(row.team_id);
    if (!set) {
      set = new Set<string>();
      memberSets.set(row.team_id, set);
    }
    set.add(row.user_id);
  }

  return teamIds
    .map((id) => ({
      id,
      name: teamNames.get(id) || id,
      memberCount: memberSets.get(id)?.size ?? 0,
      boundToServer: boundIds.has(id),
    }))
    .sort((a, b) => {
      if (a.boundToServer !== b.boundToServer) return a.boundToServer ? -1 : 1;
      const nameCmp = a.name.localeCompare(b.name);
      return nameCmp !== 0 ? nameCmp : a.id.localeCompare(b.id);
    });
}

export function enrichDocumentShareTeamNames(
  shares: DocumentShareRow[],
  groups: ServerDocumentGroup[],
): DocumentShareRow[] {
  const nameById = new Map(groups.map((g) => [g.id, g.name]));
  return shares.map((s) => {
    const teamId = s.targetTeamId ?? parseTeamShareTargetUserId(s.targetUserId);
    if (!teamId) return s;
    const resolvedName = nameById.get(teamId) ?? s.targetTeamName ?? null;
    if (resolvedName === s.targetTeamName && teamId === s.targetTeamId) return s;
    return {
      ...s,
      targetTeamId: teamId,
      targetTeamName: resolvedName,
    };
  });
}

export interface SharedWithMeItem extends DocumentShareRow {
  serverName: string | null;
}

export class DocumentSharePolicyDeniedError extends Error {
  constructor(
    public readonly shareMode: DocumentShareMode,
    public readonly status: 400 | 403 | 404 | 409,
    public readonly code: string,
    public readonly reason?: string,
    public readonly hideTarget?: boolean,
  ) {
    super(code);
    this.name = 'DocumentSharePolicyDeniedError';
  }
}

export async function checkDocumentSharePolicyInTx(
  tx: Database,
  params: {
    stage: 'grant' | 'redeem';
    actorUserId: string | null;
    serverId: string;
    serverOwnerUserId?: string | null;
    targetUserId: string | null;
    targetTeamId?: string | null;
    shareMode: string;
  },
): Promise<EnterprisePolicyDecision> {
  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.authorizeServerShareInTx) return { allowed: true };
  await assertEnterpriseSchemaGuardInTx(tx, plugin);
  let ownerUserId = params.serverOwnerUserId ?? null;
  if (!ownerUserId) {
    const serverRow = await tx.queryOne<{ user_id: string }>('SELECT user_id FROM servers WHERE id = $1', [params.serverId]);
    if (!serverRow) {
      return { allowed: false, status: 404, error: 'server_not_found' };
    }
    ownerUserId = serverRow.user_id;
  }
  return plugin.authorizeServerShareInTx(tx, {
    kind: 'daemon_doc_share',
    stage: params.stage,
    actorUserId: params.actorUserId,
    serverId: params.serverId,
    serverOwnerUserId: ownerUserId,
    targetUserId: params.targetUserId,
    targetTeamId: params.targetTeamId ?? null,
    shareMode: params.shareMode,
  });
}

function isDocShareEscalationOrRenewal(params: {
  currentRole: DocumentShareRole;
  nextRole: DocumentShareRole;
  currentAllowDownload: boolean;
  nextAllowDownload: boolean;
  currentExpiresAt: number | null;
  nextExpiresAt: number | null;
  currentAccessCodeHash: string | null;
  nextAccessCodeHash: string | null;
  currentDeviceLockEnabled: boolean;
  nextDeviceLockEnabled: boolean;
  currentBoundDeviceHash: string | null;
  nextBoundDeviceHash: string | null;
  now: number;
}): boolean {
  if (params.currentRole !== 'editor' && params.nextRole === 'editor') return true;
  if (!params.currentAllowDownload && params.nextAllowDownload) return true;
  if (params.currentAccessCodeHash && !params.nextAccessCodeHash) return true;
  if (params.currentDeviceLockEnabled && !params.nextDeviceLockEnabled) return true;
  if (params.currentBoundDeviceHash && !params.nextBoundDeviceHash) return true;
  if (params.currentExpiresAt !== null) {
    if (params.nextExpiresAt === null || params.nextExpiresAt > params.currentExpiresAt) return true;
    if (params.currentExpiresAt <= params.now && params.nextExpiresAt > params.now) return true;
  }
  return false;
}

export async function listDocumentsSharedWithUser(
  db: Database,
  userId: string,
  now = Date.now(),
): Promise<SharedWithMeItem[]> {
  const actor = await db.queryOne<{ status: string | null }>(
    'SELECT status FROM users WHERE id = $1',
    [userId],
  );
  if (actor && !isUserStatusActive(actor.status)) {
    return [];
  }

  const rows = await db.query<DbDocumentShareRow & { server_name: string | null; server_owner_user_id?: string | null }>(
    `SELECT ds.*, s.name AS server_name, s.user_id AS server_owner_user_id
       FROM document_shares ds
       JOIN servers s ON s.id = ds.server_id
       JOIN users owner ON owner.id = s.user_id
      WHERE ds.revoked_at IS NULL
        AND (ds.expires_at IS NULL OR ds.expires_at > $1)
        AND owner.status = 'active'
        AND (
          ds.target_user_id = $2
          OR ds.redeemed_by_user_id = $2
          OR ds.target_user_id = '*'
          OR ds.target_user_id LIKE 'team:%'
        )
      ORDER BY ds.updated_at DESC`,
    [now, userId],
  );
  const hasGroupCandidate = rows.some((r) => parseTeamShareTargetUserId(r.target_user_id) !== null);
  let userTeamNames = new Map<string, string>();
  if (hasGroupCandidate) {
    if (isEffectiveTeamMembershipPluginActive()) {
      const memberships = await resolveEffectiveTeamMemberships(db, userId);
      userTeamNames = await resolveMembershipTeamNames(db, memberships);
    } else {
      const userTeamRows = await db.query<{ team_id: string; name: string }>(
        `SELECT tm.team_id, t.name
           FROM team_members tm
           JOIN teams t ON t.id = tm.team_id
          WHERE tm.user_id = $1`,
        [userId],
      );
      for (const t of userTeamRows) {
        userTeamNames.set(t.team_id, t.name);
      }
    }
  }

  const teamMembershipByServer = new Map<string, boolean>();
  const filtered: Array<DbDocumentShareRow & { server_name: string | null; server_owner_user_id?: string | null }> = [];
  for (const r of rows) {
    if (r.target_user_id === userId || r.redeemed_by_user_id === userId) {
      filtered.push(r);
      continue;
    }
    const targetTeamId = parseTeamShareTargetUserId(r.target_user_id);
    if (targetTeamId) {
      if (userTeamNames.has(targetTeamId)) {
        filtered.push({
          ...r,
          target_team_name: userTeamNames.get(targetTeamId) ?? r.target_team_name ?? null,
        });
      }
      continue;
    }
    if (r.target_user_id === '*') {
      let inTeam = teamMembershipByServer.get(r.server_id);
      if (inTeam === undefined) {
        inTeam = await isUserInServerTeam(db, r.server_id, userId);
        teamMembershipByServer.set(r.server_id, inTeam);
      }
      if (inTeam) {
        filtered.push(r);
      }
    }
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  let authorized = filtered;
  if (plugin?.authorizeServerShareInTx && filtered.length > 0) {
    const decisionCache = new Map<string, Promise<boolean>>();
    const checks = await Promise.all(filtered.map(async (r) => {
      const targetTeamId = r.share_mode === 'team' ? (parseTeamShareTargetUserId(r.target_user_id) ?? null) : null;
      const cacheKey = `${r.server_id}\0${r.share_mode}\0${targetTeamId ?? ''}`;
      let allowedPromise = decisionCache.get(cacheKey);
      if (!allowedPromise) {
        allowedPromise = checkDocumentSharePolicyInTx(db, {
          stage: 'redeem',
          actorUserId: userId,
          serverId: r.server_id,
          serverOwnerUserId: r.server_owner_user_id ?? null,
          targetUserId: userId,
          targetTeamId,
          shareMode: r.share_mode,
        }).then((d) => d.allowed);
        decisionCache.set(cacheKey, allowedPromise);
      }
      return (await allowedPromise) ? r : null;
    }));
    authorized = checks.filter((r): r is NonNullable<typeof r> => r !== null);
  }

  return authorized.map((r) => ({
    ...mapDbRow(r),
    serverName: r.server_name ?? null,
  }));
}

export interface UpdateDocumentSharePatch {
  role?: DocumentShareRole;
  allowDownload?: boolean;
  participantLabel?: string | null;
  label?: string | null;
  deviceLockEnabled?: boolean;
  resetDeviceLock?: boolean;
  accessCode?: string | null;
  expiresAt?: number | null;
  actorUserId?: string;
  now?: number;
}

export async function updateDocumentShare(
  db: Database,
  shareId: string,
  serverId: string,
  patch: UpdateDocumentSharePatch,
): Promise<DocumentShareRow | null> {
  return withEnterpriseGuardedTransaction(db, async (tx) => {
    const existing = await tx.queryOne<DbDocumentShareRow>(
      'SELECT * FROM document_shares WHERE id = $1 AND server_id = $2 FOR UPDATE',
      [shareId, serverId],
    );
    if (!existing) return null;

    const now = patch.now ?? Date.now();
    const role = patch.role ?? existing.role;
    const allowDownload = patch.allowDownload ?? existing.allow_download;
    const existingExpiresAt = toNum(existing.expires_at);
    const expiresAt = Object.prototype.hasOwnProperty.call(patch, 'expiresAt')
      ? (patch.expiresAt ?? null)
      : existingExpiresAt;

    const participantLabel = patch.participantLabel !== undefined
      ? (patch.participantLabel?.trim() || null)
      : existing.participant_label;
    const label = patch.label !== undefined
      ? (patch.label?.trim() || existing.label)
      : existing.label;
    const deviceLockEnabled = patch.deviceLockEnabled !== undefined
      ? patch.deviceLockEnabled
      : existing.device_lock_enabled;
    const boundDeviceHash = (patch.resetDeviceLock || patch.deviceLockEnabled === false)
      ? null
      : existing.bound_device_hash;
    const accessCodeHash = patch.accessCode !== undefined
      ? (patch.accessCode?.trim() ? sha256Hex(patch.accessCode.trim()) : null)
      : existing.access_code_hash;

    if (
      patch.actorUserId &&
      isDocShareEscalationOrRenewal({
        currentRole: existing.role,
        nextRole: role,
        currentAllowDownload: Boolean(existing.allow_download),
        nextAllowDownload: Boolean(allowDownload),
        currentExpiresAt: existingExpiresAt,
        nextExpiresAt: expiresAt,
        currentAccessCodeHash: existing.access_code_hash,
        nextAccessCodeHash: accessCodeHash,
        currentDeviceLockEnabled: Boolean(existing.device_lock_enabled),
        nextDeviceLockEnabled: Boolean(deviceLockEnabled),
        currentBoundDeviceHash: existing.bound_device_hash,
        nextBoundDeviceHash: boundDeviceHash,
        now,
      })
    ) {
      const policy = await checkDocumentSharePolicyInTx(tx, {
        stage: 'grant',
        actorUserId: patch.actorUserId,
        serverId,
        targetUserId: existing.share_mode === 'user' ? existing.target_user_id : null,
        targetTeamId: existing.share_mode === 'team' ? (parseTeamShareTargetUserId(existing.target_user_id) ?? null) : null,
        shareMode: existing.share_mode,
      });
      if (!policy.allowed) {
        throw new DocumentSharePolicyDeniedError(
          existing.share_mode,
          policy.status,
          policy.error,
          policy.reason,
          policy.hideTarget,
        );
      }
    }

    const updated = await tx.queryOne<DbDocumentShareRow>(
      `UPDATE document_shares
          SET role = $1,
              allow_download = $2,
              participant_label = $3,
              label = $4,
              device_lock_enabled = $5,
              bound_device_hash = $6,
              access_code_hash = $7,
              expires_at = $8,
              updated_at = $9
        WHERE id = $10 AND server_id = $11
        RETURNING *`,
      [
        role,
        allowDownload,
        participantLabel,
        label,
        deviceLockEnabled,
        boundDeviceHash,
        accessCodeHash,
        expiresAt,
        now,
        shareId,
        serverId,
      ],
    );
    return updated ? mapDbRow(updated) : null;
  });
}

export async function revokeDocumentShare(
  db: Database,
  shareId: string,
  serverId: string,
  now = Date.now(),
): Promise<DocumentShareRow | null> {
  const row = await db.queryOne<DbDocumentShareRow>(
    `UPDATE document_shares
        SET revoked_at = COALESCE(revoked_at, $1),
            updated_at = $1
      WHERE id = $2 AND server_id = $3
      RETURNING *`,
    [now, shareId, serverId],
  );
  return row ? mapDbRow(row) : null;
}

export interface VerifyExternalShareInput {
  rawToken: string;
  accessCode?: string | null;
  deviceToken?: string | null;
  passkeyCredentialId?: string | null;
  passkeyChallengeId?: string | null;
  passkeyResponse?: Record<string, unknown> | null;
  rpId?: string;
  origin?: string;
  userId?: string | null;
  now?: number;
}

export type VerifyExternalShareResult =
  | {
      ok: true;
      share: DocumentShareRow;
      deviceToken: string;
      deviceBound: boolean;
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 410;
      error: string;
    };

/**
 * Scheme 1: Verify external link token + optional accessCode + bind or verify first-device / Passkey lock.
 */
export interface ResolvedClientDeviceCredential {
  deviceToken: string;
  migratedLegacyUserCookie: boolean;
  rejected: boolean;
}

/**
 * Resolve a client-supplied deviceToken, rejecting bare internal/credential prefixes
 * except legacy `user:<authenticatedUserId>` compatibility values which are cleared
 * so binding derives strictly from the authenticated user session.
 */
export function resolveClientDeviceCredential(
  rawDeviceToken: string | null | undefined,
  authenticatedUserId: string | null | undefined,
): ResolvedClientDeviceCredential {
  const trimmed = rawDeviceToken?.trim() ?? '';
  if (!trimmed) {
    return { deviceToken: '', migratedLegacyUserCookie: false, rejected: false };
  }
  if (/^user:/i.test(trimmed)) {
    const claimedUserId = trimmed.slice(5);
    if (authenticatedUserId && claimedUserId === authenticatedUserId) {
      return { deviceToken: '', migratedLegacyUserCookie: true, rejected: false };
    }
    return { deviceToken: '', migratedLegacyUserCookie: false, rejected: true };
  }
  if (/^(?:passkey:|cred_)/i.test(trimmed)) {
    return { deviceToken: '', migratedLegacyUserCookie: false, rejected: true };
  }
  return { deviceToken: trimmed, migratedLegacyUserCookie: false, rejected: false };
}

export async function verifyAndBindExternalShareDevice(
  db: Database,
  input: VerifyExternalShareInput,
): Promise<VerifyExternalShareResult> {
  const now = input.now ?? Date.now();
  const share = await getDocumentShareByToken(db, input.rawToken);
  if (!share) {
    return { ok: false, status: 404, error: 'share_not_found' };
  }
  if (share.revokedAt !== null) {
    return { ok: false, status: 410, error: 'share_revoked' };
  }
  if (share.expiresAt !== null && share.expiresAt <= now) {
    return { ok: false, status: 410, error: 'share_expired' };
  }
  if (share.shareMode === 'magic_invite') {
    return { ok: false, status: 403, error: 'magic_invite_requires_redemption' };
  }

  // Verify access code when configured
  if (share.accessCodeHash) {
    const supplied = input.accessCode?.trim() ?? '';
    if (!supplied || sha256Hex(supplied) !== share.accessCodeHash) {
      return { ok: false, status: 401, error: 'invalid_access_code' };
    }
  }

  const verifyActorUserId = input.userId?.trim() || null;

  return withEnterpriseGuardedTransaction(db, async (tx): Promise<VerifyExternalShareResult> => {
    const policy = await checkDocumentSharePolicyInTx(tx, {
      stage: 'redeem',
      actorUserId: verifyActorUserId,
      serverId: share.serverId,
      targetUserId: verifyActorUserId,
      targetTeamId: share.targetTeamId ?? null,
      shareMode: share.shareMode,
    });
    if (!policy.allowed) {
      return { ok: false, status: policy.status, error: policy.error };
    }

    // Never trust a bare passkeyCredentialId string without cryptographic WebAuthn assertion verification
    let verifiedPasskeyToken: string | null = null;
    if (input.passkeyCredentialId?.trim() || input.passkeyResponse) {
      if (!input.passkeyChallengeId?.trim() || !input.passkeyResponse || typeof input.passkeyResponse !== 'object') {
        return { ok: false, status: 401, error: 'passkey_assertion_required' };
      }
      const challengeRow = await tx.queryOne<{ challenge: string }>(
        'SELECT challenge FROM passkey_challenges WHERE id = $1 AND expires_at > $2 AND id NOT LIKE $3',
        [input.passkeyChallengeId.trim(), now, 'doc-relay-ticket:%'],
      );
      if (!challengeRow) {
        return { ok: false, status: 401, error: 'passkey_challenge_expired' };
      }
      await tx.execute('DELETE FROM passkey_challenges WHERE id = $1 AND id NOT LIKE $2', [
        input.passkeyChallengeId.trim(),
        'doc-relay-ticket:%',
      ]);

      const respId = typeof input.passkeyResponse.id === 'string'
        ? input.passkeyResponse.id
        : (input.passkeyCredentialId?.trim() ?? '');
      if (!respId) {
        return { ok: false, status: 401, error: 'invalid_passkey_response' };
      }
      const storedCred = await tx.queryOne<{
        id: string;
        user_id: string;
        public_key: string;
        counter: number;
        transports: string | null;
      }>(
        'SELECT id, user_id, public_key, counter, transports FROM passkey_credentials WHERE id = $1',
        [respId],
      );
      if (!storedCred) {
        return { ok: false, status: 403, error: 'wrong_passkey' };
      }
      try {
        const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
        const verification = await verifyAuthenticationResponse({
          response: input.passkeyResponse as unknown as Parameters<typeof VerifyAuthenticationResponse>[0]['response'],
          expectedChallenge: challengeRow.challenge,
          expectedOrigin: input.origin ?? 'http://localhost',
          expectedRPID: input.rpId ?? 'localhost',
          credential: {
            id: storedCred.id,
            publicKey: Uint8Array.from(Buffer.from(storedCred.public_key, 'base64')),
            counter: storedCred.counter,
            transports: storedCred.transports ? JSON.parse(storedCred.transports) : undefined,
          },
        });
        if (!verification.verified) {
          return { ok: false, status: 401, error: 'passkey_verification_failed' };
        }
        await tx.execute(
          'UPDATE passkey_credentials SET counter = $1, last_used_at = $2 WHERE id = $3',
          [verification.authenticationInfo.newCounter, now, storedCred.id],
        );
        const nonce = randomHex(16);
        const proofSig = sha256Hex(`doc-passkey-proof:v1:${share.id}:${storedCred.id}:${nonce}`);
        verifiedPasskeyToken = `pkey_${nonce}.${proofSig}`;
      } catch {
        return { ok: false, status: 401, error: 'passkey_verification_failed' };
      }
    }

    // Reject attempts to pass the stored boundDeviceHash itself as the raw deviceToken,
    // and reject bare passkey/credential prefixes (while migrating legacy `user:<self>` cookies).
    const cred = resolveClientDeviceCredential(input.deviceToken, input.userId);
    if (cred.rejected) {
      return { ok: false, status: 403, error: 'invalid_device_token' };
    }
    const rawSuppliedDevice = cred.deviceToken;
    if (rawSuppliedDevice && share.boundDeviceHash && rawSuppliedDevice === share.boundDeviceHash) {
      return { ok: false, status: 403, error: 'device_locked_to_another_device' };
    }

    const defaultGeneratedToken = share.accessCodeHash
      ? (() => {
          const nonce = randomHex(16);
          return `dpin_${nonce}.${sha256Hex(`doc-pin-proof:v1:${share.id}:${share.accessCodeHash}:${nonce}`)}`;
        })()
      : `dev_${randomHex(24)}`;

    const authUserToken = input.userId?.trim() ? `user:${input.userId.trim()}` : '';
    const boundToCurrentUser = Boolean(
      authUserToken && share.boundDeviceHash && sha256Hex(authUserToken) === share.boundDeviceHash,
    );

    // Determine candidate device credential token (prefer matching user lock if share is already bound to authUserToken)
    const candidateToken =
      verifiedPasskeyToken
        ? verifiedPasskeyToken
        : boundToCurrentUser && (!rawSuppliedDevice || sha256Hex(rawSuppliedDevice) !== share.boundDeviceHash)
          ? authUserToken
          : rawSuppliedDevice
            ? rawSuppliedDevice
            : authUserToken
              ? authUserToken
              : defaultGeneratedToken;

    const candidateHash = sha256Hex(candidateToken);

    if (share.deviceLockEnabled) {
      if (!share.boundDeviceHash) {
        // First device/Passkey opens link: atomically bind when bound_device_hash IS NULL
        const updated = await tx.queryOne<DbDocumentShareRow>(
          `UPDATE document_shares
              SET bound_device_hash = $1,
                  updated_at = $2
            WHERE id = $3 AND bound_device_hash IS NULL
            RETURNING *`,
          [candidateHash, now, share.id],
        );
        if (updated) {
          if (share.accessCodeHash) {
            recordVerifiedExternalSharePin(share.id, share.accessCodeHash, candidateToken);
          }
          return {
            ok: true,
            share: mapDbRow(updated),
            deviceToken: candidateToken,
            deviceBound: true,
          };
        }
        // Race condition: re-read to verify if bound to same hash
        const recheck = await getDocumentShareById(tx, share.id);
        if (!recheck || recheck.boundDeviceHash !== candidateHash) {
          return { ok: false, status: 403, error: 'device_locked_to_another_device' };
        }
        if (share.accessCodeHash) {
          recordVerifiedExternalSharePin(share.id, share.accessCodeHash, candidateToken);
        }
        return {
          ok: true,
          share: recheck,
          deviceToken: candidateToken,
          deviceBound: true,
        };
      }

      if (share.boundDeviceHash !== candidateHash) {
        return { ok: false, status: 403, error: 'device_locked_to_another_device' };
      }
    }

    if (share.accessCodeHash) {
      recordVerifiedExternalSharePin(share.id, share.accessCodeHash, candidateToken);
    }

    return {
      ok: true,
      share,
      deviceToken: candidateToken,
      deviceBound: Boolean(share.deviceLockEnabled),
    };
  });
}

export interface RedeemMagicInviteInput {
  rawToken: string;
  displayName: string;
  existingUserId?: string | null;
  accessCode?: string | null;
  now?: number;
}

export type RedeemMagicInviteResult =
  | {
      ok: true;
      share: DocumentShareRow;
      userId: string;
      displayName: string;
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 410;
      error: string;
    };

/**
 * Scheme 3: One-time Magic Link redemption.
 * Atomically marks `redeemed_at` and binds the share rule to a newly created (or existing) collaborator user.
 */
export async function redeemMagicInviteShare(
  db: Database,
  input: RedeemMagicInviteInput,
): Promise<RedeemMagicInviteResult> {
  const now = input.now ?? Date.now();
  const displayName = input.displayName.trim();
  if (!displayName) {
    return { ok: false, status: 400, error: 'missing_display_name' };
  }

  const share = await getDocumentShareByToken(db, input.rawToken);
  if (!share || share.shareMode !== 'magic_invite') {
    return { ok: false, status: 404, error: 'magic_invite_not_found' };
  }
  if (share.revokedAt !== null) {
    return { ok: false, status: 410, error: 'share_revoked' };
  }
  if (share.expiresAt !== null && share.expiresAt <= now) {
    return { ok: false, status: 410, error: 'share_expired' };
  }
  if (share.accessCodeHash) {
    const supplied = input.accessCode?.trim() ?? '';
    if (!supplied || sha256Hex(supplied) !== share.accessCodeHash) {
      return { ok: false, status: 401, error: 'invalid_access_code' };
    }
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  const redeemActorId = input.existingUserId?.trim() || null;
  if (plugin?.authorizeServerShareInTx) {
    return withEnterpriseGuardedTransaction(db, async (tx) => {
      await assertEnterpriseSchemaGuardInTx(tx, plugin);
      const serverRow = await tx.queryOne<{ user_id: string }>('SELECT user_id FROM servers WHERE id = $1', [share.serverId]);
      if (!serverRow) {
        return { ok: false, status: 404, error: 'magic_invite_not_found' };
      }
      const policy = await plugin.authorizeServerShareInTx!(tx, {
        kind: 'daemon_doc_share',
        stage: 'redeem',
        actorUserId: redeemActorId,
        serverId: share.serverId,
        serverOwnerUserId: serverRow.user_id,
        targetUserId: redeemActorId,
        targetTeamId: share.targetTeamId ?? null,
        shareMode: 'magic_invite',
      });
      if (!policy.allowed) {
        return { ok: false, status: policy.status, error: policy.error };
      }

      if (share.redeemedAt !== null) {
        if (input.existingUserId && share.redeemedByUserId === input.existingUserId) {
          return {
            ok: true,
            share,
            userId: share.redeemedByUserId,
            displayName: share.participantLabel || displayName,
          };
        }
        return { ok: false, status: 409, error: 'magic_invite_already_redeemed' };
      }

      let userId = input.existingUserId?.trim() || '';
      if (!userId) {
        userId = `extusr_${randomHex(12)}`;
        await tx.execute(
          `INSERT INTO users (id, display_name, status, created_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING`,
          [userId, displayName, USER_STATUS.ACTIVE, now],
        );
        await seedNewUserDefaultPreferences(tx, userId, now);
      }

      const updated = await tx.queryOne<DbDocumentShareRow>(
        `UPDATE document_shares
            SET redeemed_by_user_id = $1,
                redeemed_at = $2,
                target_user_id = $1,
                participant_label = COALESCE(participant_label, $3),
                updated_at = $2
          WHERE id = $4 AND redeemed_at IS NULL AND revoked_at IS NULL
          RETURNING *`,
        [userId, now, displayName, share.id],
      );

      if (!updated) {
        return { ok: false, status: 409, error: 'magic_invite_already_redeemed' };
      }

      return {
        ok: true,
        share: mapDbRow(updated),
        userId,
        displayName,
      };
    });
  }

  // If already redeemed, refuse re-redemption unless it's the exact same user
  if (share.redeemedAt !== null) {
    if (input.existingUserId && share.redeemedByUserId === input.existingUserId) {
      return {
        ok: true,
        share,
        userId: share.redeemedByUserId,
        displayName: share.participantLabel || displayName,
      };
    }
    return { ok: false, status: 409, error: 'magic_invite_already_redeemed' };
  }

  let userId = input.existingUserId?.trim() || '';
  if (!userId) {
    userId = `extusr_${randomHex(12)}`;
    await db.execute(
      `INSERT INTO users (id, display_name, status, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [userId, displayName, USER_STATUS.ACTIVE, now],
    );
    await seedNewUserDefaultPreferences(db, userId, now);
  }

  const updated = await db.queryOne<DbDocumentShareRow>(
    `UPDATE document_shares
        SET redeemed_by_user_id = $1,
            redeemed_at = $2,
            target_user_id = $1,
            participant_label = COALESCE(participant_label, $3),
            updated_at = $2
      WHERE id = $4 AND redeemed_at IS NULL AND revoked_at IS NULL
      RETURNING *`,
    [userId, now, displayName, share.id],
  );

  if (!updated) {
    return { ok: false, status: 409, error: 'magic_invite_already_redeemed' };
  }

  return {
    ok: true,
    share: mapDbRow(updated),
    userId,
    displayName,
  };
}

export interface ResolveDocumentAccessInput {
  serverId: string;
  userId?: string | null;
  externalShareToken?: string | null;
  deviceToken?: string | null;
  /**
   * Server-computed proof binding the current request's inline PIN verification
   * to the exact `(shareId, accessCodeHash)` version observed on the share row
   * (not persisted until access succeeds).
   */
  verifiedPin?: {
    shareId: string;
    accessCodeHash: string;
  } | null;
  filePath: string;
  userSva?: number | null;
  userIssuedAt?: number | null;
  now?: number;
}

export interface EffectiveDocumentAccess {
  allowed: boolean;
  role: DocumentShareRole | null;
  allowDownload: boolean;
  isOwner: boolean;
  canManageShare: boolean;
  ownerUserId?: string | null;
  sharedTeamId?: string | null;
  shareId?: string | null;
  shareMode?: DocumentShareMode | null;
  participantLabel?: string | null;
  targetPath?: string | null;
  targetKind?: DocumentShareTargetKind | null;
  reason?: string;
}

/**
 * Core permission resolver for documents & folders across:
 * 1. Path normalization & anti-traversal
 * 2. Server Owner / Admin full authority
 * 3. Internal user / redeemed Magic Link / team (`*`) grants (exact file override > deepest folder inheritance, specific user > `*`)
 * 4. External link (`external_link`) & Magic Link (`magic_invite`) token + first-device/Passkey lock + child file override
 */
export async function resolveEffectiveDocumentAccess(
  db: Database,
  input: ResolveDocumentAccessInput,
): Promise<EffectiveDocumentAccess> {
  const denied = (reason: string): EffectiveDocumentAccess => ({
    allowed: false,
    role: null,
    allowDownload: false,
    isOwner: false,
    canManageShare: false,
    reason,
  });

  // 1. Path normalization & anti-traversal
  const normPath = normalizeDocumentSharePath(input.filePath);
  if (!normPath) {
    return denied('invalid_path');
  }

  const now = input.now ?? Date.now();

  // Check server & owner status
  const server = await db.queryOne<{ id: string; user_id: string; owner_status: string | null }>(
    `SELECT id, user_id,
            (SELECT u.status FROM users u WHERE u.id = servers.user_id) AS owner_status
       FROM servers WHERE id = $1`,
    [input.serverId],
  );
  if (!server || !isUserStatusActive(server.owner_status)) {
    return denied('server_not_found');
  }

  const userId = input.userId?.trim() || null;

  // 2. Server Owner / Admin directly holds highest permission
  if (userId) {
    const memberRole = await resolveServerMembershipRole(db, input.serverId, userId);
    if (memberRole === 'owner' || memberRole === 'admin') {
      return {
        allowed: true,
        role: 'editor',
        allowDownload: true,
        isOwner: memberRole === 'owner',
        canManageShare: true,
        ownerUserId: server.user_id,
        sharedTeamId: null,
        targetPath: normPath,
      };
    }
  }

  // 4. External Share Token (`external_link` / `magic_invite`) validation
  const rawToken = input.externalShareToken?.trim() || null;
  if (rawToken) {
    const tokenHash = sha256Hex(rawToken);
    const extRow = await db.queryOne<DbDocumentShareRow>(
      'SELECT * FROM document_shares WHERE server_id = $1 AND share_token_hash = $2',
      [input.serverId, tokenHash],
    );
    if (!extRow) return denied('share_not_found');
    if (extRow.revoked_at !== null) return denied('share_revoked');
    const exp = toNum(extRow.expires_at);
    if (exp !== null && exp <= now) return denied('share_expired');

    // Magic Invite tokens MUST be redeemed first via redeemMagicInviteShare;
    // unredeemed magic_invite raw tokens or tokens redeemed by a different user are never accepted directly.
    if (extRow.share_mode === 'magic_invite') {
      if (!extRow.redeemed_at || !extRow.redeemed_by_user_id) {
        return denied('magic_invite_requires_redemption');
      }
      if (userId !== extRow.redeemed_by_user_id) {
        return denied('magic_invite_already_redeemed');
      }
      const redeemedActor = await db.queryOne<{ status: string | null; sessions_valid_after?: string | number | null }>(
        'SELECT status, sessions_valid_after FROM users WHERE id = $1',
        [extRow.redeemed_by_user_id],
      );
      if (!redeemedActor || !isUserStatusActive(redeemedActor.status)) {
        return denied('user_inactive');
      }
      const sva = Number(redeemedActor.sessions_valid_after ?? 0) || 0;
      if (sva > 0) {
        const epochCurrent =
          typeof input.userSva === 'number'
            ? sva <= input.userSva
            : typeof input.userIssuedAt === 'number'
              ? input.userIssuedAt * 1000 >= sva
              : false;
        if (!epochCurrent) {
          return denied('session_revoked');
        }
      }
    }

    // Scope check
    if (extRow.target_kind === 'file') {
      if (normPath !== extRow.target_path) return denied('path_out_of_scope');
    } else {
      if (!isPathWithinSharedFolder(normPath, extRow.target_path)) {
        return denied('path_out_of_scope');
      }
    }

    const cred = resolveClientDeviceCredential(input.deviceToken, userId);
    if (cred.rejected) {
      return denied('device_locked');
    }

    const authUserToken = userId ? `user:${userId}` : '';
    const boundToCurrentUser = Boolean(
      authUserToken && extRow.bound_device_hash && sha256Hex(authUserToken) === extRow.bound_device_hash,
    );
    const suppliedDeviceToken =
      boundToCurrentUser && (!cred.deviceToken || sha256Hex(cred.deviceToken) !== extRow.bound_device_hash)
        ? authUserToken
        : (cred.deviceToken || authUserToken);

    // Reject attempts to pass the stored bound_device_hash itself as raw deviceToken
    if (suppliedDeviceToken && extRow.bound_device_hash && suppliedDeviceToken === extRow.bound_device_hash) {
      return denied('device_locked');
    }

    // Mandatory PIN check: when access_code_hash is configured on an external_link,
    // the caller MUST have completed verifyAndBindExternalShareDevice for this deviceToken
    // or supplied a matching inline PIN bound to this exact (shareId, access_code_hash) version.
    if (extRow.share_mode === 'external_link' && extRow.access_code_hash) {
      const inlinePinMatches = Boolean(
        input.verifiedPin &&
        input.verifiedPin.shareId === extRow.id &&
        input.verifiedPin.accessCodeHash === extRow.access_code_hash,
      );
      if (!inlinePinMatches && !hasVerifiedExternalSharePin(extRow.id, extRow.access_code_hash, suppliedDeviceToken, now)) {
        return denied('access_code_verification_required');
      }
    }

    // Check enterprise redeem policy BEFORE first-access device binding mutation so denied requests leave zero DB side effects
    const plugin = getLoadedEnterpriseServerPlugin();
    if (plugin?.authorizeServerShareInTx) {
      const policy = await plugin.authorizeServerShareInTx(db, {
        kind: 'daemon_doc_share',
        stage: 'redeem',
        actorUserId: userId,
        serverId: input.serverId,
        serverOwnerUserId: server.user_id,
        targetUserId: userId,
        targetTeamId: extRow.share_mode === 'team' ? (parseTeamShareTargetUserId(extRow.target_user_id) ?? null) : null,
        shareMode: extRow.share_mode,
      });
      if (!policy.allowed) {
        return denied(policy.error);
      }
    }

    // Device / Passkey lock verification
    if (extRow.device_lock_enabled) {
      if (!suppliedDeviceToken) {
        return denied('device_locked');
      }
      const suppliedHash = sha256Hex(suppliedDeviceToken);
      if (extRow.bound_device_hash) {
        if (suppliedHash !== extRow.bound_device_hash) {
          return denied('device_locked');
        }
      } else if (!extRow.access_code_hash) {
        // Bind on first access when no access code gate is configured, using atomic CAS + re-read
        const updated = await db.queryOne<DbDocumentShareRow>(
          `UPDATE document_shares
              SET bound_device_hash = $1,
                  updated_at = $2
            WHERE id = $3 AND bound_device_hash IS NULL
            RETURNING *`,
          [suppliedHash, now, extRow.id],
        );
        if (!updated) {
          const recheck = await getDocumentShareById(db, extRow.id);
          if (!recheck || recheck.boundDeviceHash !== suppliedHash) {
            return denied('device_locked');
          }
        }
      } else {
        return denied('device_locked');
      }
    }

    let effectiveRole: DocumentShareRole = extRow.role;
    let effectiveAllowDownload = Boolean(extRow.allow_download);

    // Check child file override when folder is shared via external link
    if (extRow.target_kind === 'folder' && normPath !== extRow.target_path) {
      const childOverrides = await db.query<DbDocumentShareRow>(
        `SELECT * FROM document_shares
          WHERE server_id = $1
            AND target_kind = 'file'
            AND target_path = $2
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $3)`,
        [input.serverId, normPath, now],
      );
      if (childOverrides.length > 0) {
        // Prefer specific override for this share/user, else wildcard '*' or file-level restriction
        const specific = childOverrides.find(
          (c) =>
            c.target_user_id === extRow.target_user_id ||
            (userId && c.target_user_id === userId),
        );
        const rule = specific ?? childOverrides.find((c) => c.target_user_id === '*') ?? childOverrides[0];
        if (rule) {
          if (specific) {
            effectiveRole = rule.role;
            effectiveAllowDownload = Boolean(rule.allow_download);
          } else {
            if (rule.role === 'viewer') effectiveRole = 'viewer';
            if (!rule.allow_download) effectiveAllowDownload = false;
          }
        }
      }
    }

    return {
      allowed: true,
      role: effectiveRole,
      allowDownload: effectiveAllowDownload,
      isOwner: false,
      canManageShare: false,
      shareId: extRow.id,
      shareMode: extRow.share_mode,
      participantLabel: extRow.participant_label,
      targetPath: extRow.target_path,
      targetKind: extRow.target_kind,
    };
  }

  // 3. Internal user / redeemed Magic Link / team ('*') share check
  if (!userId) {
    return denied('unauthenticated');
  }

  const actor = await db.queryOne<{ status: string | null }>(
    'SELECT status FROM users WHERE id = $1',
    [userId],
  );
  if (!actor || !isUserStatusActive(actor.status)) {
    return denied('user_inactive');
  }

  const activeSharesRaw = await db.query<DbDocumentShareRow>(
    `SELECT * FROM document_shares
      WHERE server_id = $1
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > $2)
        AND (
          target_user_id = $3
          OR redeemed_by_user_id = $3
          OR target_user_id = '*'
          OR target_user_id LIKE 'team:%'
        )`,
    [input.serverId, now, userId],
  );

  // Team group ('team:<id>') shares apply to current active members of that group;
  // legacy wildcard ('*') shares apply if the user is a member of this server's team.
  const hasGroupCandidate = activeSharesRaw.some(
    (r) => parseTeamShareTargetUserId(r.target_user_id) !== null,
  );
  const memberTeamSet = new Set<string>();
  if (hasGroupCandidate) {
    if (isEffectiveTeamMembershipPluginActive()) {
      const { allTeamIds } = await resolveEffectiveTeamIds(db, userId);
      for (const id of allTeamIds) memberTeamSet.add(id);
    } else {
      const memberTeamRows = await db.query<{ team_id: string }>(
        'SELECT team_id FROM team_members WHERE user_id = $1',
        [userId],
      );
      for (const row of memberTeamRows) memberTeamSet.add(row.team_id);
    }
  }

  const hasWildcardCandidate = activeSharesRaw.some(
    (r) => r.target_user_id === '*' && r.target_user_id !== userId && r.redeemed_by_user_id !== userId,
  );
  const userInServerTeam = hasWildcardCandidate
    ? await isUserInServerTeam(db, input.serverId, userId)
    : false;
  const activeShares = activeSharesRaw.filter((r) => {
    if (r.target_user_id === userId || r.redeemed_by_user_id === userId) return true;
    const targetTeamId = parseTeamShareTargetUserId(r.target_user_id);
    if (targetTeamId) return memberTeamSet.has(targetTeamId);
    return r.target_user_id === '*' && userInServerTeam;
  });

  if (activeShares.length === 0) {
    return denied('no_active_share');
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  let authorizedShares = activeShares;
  if (plugin?.authorizeServerShareInTx) {
    const allowedByPolicyKey = new Map<string, boolean>();
    for (const r of activeShares) {
      const targetTeamId = r.share_mode === 'team' ? (parseTeamShareTargetUserId(r.target_user_id) ?? null) : null;
      const policyKey = `${r.share_mode}\0${targetTeamId ?? ''}`;
      if (allowedByPolicyKey.has(policyKey)) continue;
      const decision = await plugin.authorizeServerShareInTx(db, {
        kind: 'daemon_doc_share',
        stage: 'redeem',
        actorUserId: userId,
        serverId: input.serverId,
        serverOwnerUserId: server.user_id,
        targetUserId: userId,
        targetTeamId,
        shareMode: r.share_mode,
      });
      allowedByPolicyKey.set(policyKey, decision.allowed);
    }
    authorizedShares = activeShares.filter((r) => {
      const targetTeamId = r.share_mode === 'team' ? (parseTeamShareTargetUserId(r.target_user_id) ?? null) : null;
      return allowedByPolicyKey.get(`${r.share_mode}\0${targetTeamId ?? ''}`) === true;
    });
    if (authorizedShares.length === 0) {
      return denied('enterprise_external_share_forbidden');
    }
  }

  // Priority tier: specific user (0) > explicit group share team:<id> (1) > legacy wildcard * (2)
  const sharePrincipalTier = (r: DbDocumentShareRow): number => {
    if (r.target_user_id === userId || r.redeemed_by_user_id === userId) return 0;
    if (parseTeamShareTargetUserId(r.target_user_id) !== null) return 1;
    return 2;
  };

  const compareTieAtSameDepth = (a: DbDocumentShareRow, b: DbDocumentShareRow): number => {
    const tierDiff = sharePrincipalTier(a) - sharePrincipalTier(b);
    if (tierDiff !== 0) return tierDiff;
    const updatedDiff = (toNum(b.updated_at) ?? 0) - (toNum(a.updated_at) ?? 0);
    if (updatedDiff !== 0) return updatedDiff;
    if (a.role !== b.role) return a.role === 'editor' ? -1 : 1;
    if (Boolean(a.allow_download) !== Boolean(b.allow_download)) {
      return a.allow_download ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  };

  // Priority 3a: Exact single-file match (`target_kind = 'file'`) overrides folder inheritance!
  // Specific user (`userId`) takes priority over explicit group (`team:<id>`), which beats wildcard (`'*'`).
  const exactFileMatches = authorizedShares
    .filter((r) => r.target_kind === 'file' && r.target_path === normPath)
    .sort(compareTieAtSameDepth);

  if (exactFileMatches.length > 0) {
    const match = exactFileMatches[0]!;
    return {
      allowed: true,
      role: match.role,
      allowDownload: Boolean(match.allow_download),
      isOwner: false,
      canManageShare: false,
      ownerUserId: server.user_id,
      sharedTeamId: parseTeamShareTargetUserId(match.target_user_id),
      shareId: match.id,
      shareMode: match.share_mode,
      participantLabel: match.participant_label,
      targetPath: match.target_path,
      targetKind: match.target_kind,
    };
  }

  // Priority 3b: Ancestor folder match (`target_kind = 'folder'`), deepest folder path first,
  // then specific user (`userId`) before explicit group (`team:<id>`) before wildcard (`'*'`).
  const folderMatches = authorizedShares
    .filter((r) => r.target_kind === 'folder' && isPathWithinSharedFolder(normPath, r.target_path))
    .sort((a, b) => {
      if (b.target_path.length !== a.target_path.length) {
        return b.target_path.length - a.target_path.length;
      }
      return compareTieAtSameDepth(a, b);
    });

  if (folderMatches.length > 0) {
    const match = folderMatches[0]!;
    return {
      allowed: true,
      role: match.role,
      allowDownload: Boolean(match.allow_download),
      isOwner: false,
      canManageShare: false,
      ownerUserId: server.user_id,
      sharedTeamId: parseTeamShareTargetUserId(match.target_user_id),
      shareId: match.id,
      shareMode: match.share_mode,
      participantLabel: match.participant_label,
      targetPath: match.target_path,
      targetKind: match.target_kind,
    };
  }

  return denied('path_not_shared');
}

// ─────────────────────────────────────────────────────────────────────────────
// Authoritative PostgreSQL ONLYOFFICE Collaborative Room & Commit WAL
// ─────────────────────────────────────────────────────────────────────────────

export interface OnlyOfficeRoomRow {
  server_id: string;
  normalized_path: string;
  current_confirmed_hash: string;
  committed_hash: string;
  last_force_saved_hash: string | null;
  active_key: string;
  session_epoch: number;
  commit_seq: number;
  active: boolean;
  updated_at: number;
}

export interface OnlyOfficeCommitJournalRow {
  server_id: string;
  normalized_path: string;
  room_key: string;
  target_hash: string;
  session_epoch: number;
  phase: string;
  owner_token?: string;
  expected_seq?: number;
  updated_at: number;
}

export async function getOnlyOfficeRoomRecord(
  db: Database,
  serverId: string,
  normalizedPath: string,
): Promise<OnlyOfficeRoomRow | null> {
  const row = await db.queryOne<OnlyOfficeRoomRow>(
    `SELECT server_id, normalized_path, current_confirmed_hash, committed_hash, last_force_saved_hash,
            active_key, session_epoch, commit_seq, active, updated_at
     FROM onlyoffice_rooms
     WHERE server_id = $1 AND normalized_path = $2`,
    [serverId, normalizedPath],
  );
  if (!row) return null;
  return {
    ...row,
    session_epoch: Number(row.session_epoch),
    commit_seq: Number(row.commit_seq),
    active: Boolean(row.active),
    updated_at: Number(row.updated_at),
  };
}

export async function upsertOnlyOfficeRoomRecord(
  db: Database,
  room: OnlyOfficeRoomRow,
): Promise<void> {
  await db.execute(
    `INSERT INTO onlyoffice_rooms (
       server_id, normalized_path, current_confirmed_hash, committed_hash,
       last_force_saved_hash, active_key, session_epoch, commit_seq, active, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (server_id, normalized_path) DO UPDATE SET
       current_confirmed_hash = EXCLUDED.current_confirmed_hash,
       committed_hash = EXCLUDED.committed_hash,
       last_force_saved_hash = EXCLUDED.last_force_saved_hash,
       active_key = EXCLUDED.active_key,
       session_epoch = EXCLUDED.session_epoch,
       commit_seq = EXCLUDED.commit_seq,
       active = EXCLUDED.active,
       updated_at = EXCLUDED.updated_at
     WHERE EXCLUDED.session_epoch > onlyoffice_rooms.session_epoch
        OR (EXCLUDED.session_epoch = onlyoffice_rooms.session_epoch AND EXCLUDED.commit_seq >= onlyoffice_rooms.commit_seq)`,
    [
      room.server_id,
      room.normalized_path,
      room.current_confirmed_hash,
      room.committed_hash,
      room.last_force_saved_hash,
      room.active_key,
      room.session_epoch,
      room.commit_seq,
      room.active,
      room.updated_at,
    ],
  );
}

export async function deleteOnlyOfficeRoomRecord(
  db: Database,
  serverId: string,
  normalizedPath: string,
): Promise<void> {
  await db.execute(
    `DELETE FROM onlyoffice_rooms WHERE server_id = $1 AND normalized_path = $2`,
    [serverId, normalizedPath],
  );
}

export interface CommitClaimParams {
  serverId: string;
  normalizedPath: string;
  expectedKey: string;
  expectedEpoch: number;
  expectedSeq: number;
  targetHash: string;
  ownerToken: string;
  isTerminal?: boolean;
  phase?: string;
  now?: number;
  leaseMs?: number;
}

export async function claimOnlyOfficeCommitOwner(
  db: Database,
  params: CommitClaimParams,
): Promise<{ ok: true } | { ok: false; reason: 'conflict' | 'stale_version' | 'held_by_other_owner' }> {
  const now = params.now ?? Date.now();
  const leaseMs = params.leaseMs ?? 30000;
  const claimPhase =
    params.phase ?? (params.isTerminal ? `terminal:${params.ownerToken}` : `intent:${params.ownerToken}`);

  const executeClaim = async (tx: Database) => {
    const room = await tx.queryOne<OnlyOfficeRoomRow>(
      `SELECT * FROM onlyoffice_rooms WHERE server_id = $1 AND normalized_path = $2 FOR UPDATE`,
      [params.serverId, params.normalizedPath],
    );
    if (room) {
      if (
        Number(room.session_epoch) !== params.expectedEpoch ||
        Number(room.commit_seq) !== params.expectedSeq ||
        room.active_key !== params.expectedKey
      ) {
        return { ok: false, reason: 'stale_version' as const };
      }
    }

    const journal = await tx.queryOne<OnlyOfficeCommitJournalRow>(
      `SELECT * FROM onlyoffice_commit_journal WHERE server_id = $1 AND normalized_path = $2 FOR UPDATE`,
      [params.serverId, params.normalizedPath],
    );
    if (journal) {
      const jOwner =
        journal.owner_token ||
        (journal.phase?.startsWith('intent:')
          ? journal.phase.slice(7)
          : journal.phase?.startsWith('terminal:')
            ? journal.phase.slice(9)
            : '');
      const isExpired = now - Number(journal.updated_at) > leaseMs;
      if (jOwner && jOwner !== params.ownerToken && !isExpired) {
        return { ok: false, reason: 'held_by_other_owner' as const };
      }
    }

    await tx.execute(
      `INSERT INTO onlyoffice_commit_journal (
         server_id, normalized_path, room_key, target_hash, session_epoch, phase, owner_token, expected_seq, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (server_id, normalized_path) DO UPDATE SET
         room_key = EXCLUDED.room_key,
         target_hash = EXCLUDED.target_hash,
         session_epoch = EXCLUDED.session_epoch,
         phase = EXCLUDED.phase,
         owner_token = EXCLUDED.owner_token,
         expected_seq = EXCLUDED.expected_seq,
         updated_at = EXCLUDED.updated_at`,
      [
        params.serverId,
        params.normalizedPath,
        params.expectedKey,
        params.targetHash,
        params.expectedEpoch,
        claimPhase,
        params.ownerToken,
        params.expectedSeq,
        now,
      ],
    );

    // Verify room didn't advance and exclusive journal claim was acquired
    const verifyRoom = await tx.queryOne<OnlyOfficeRoomRow>(
      `SELECT * FROM onlyoffice_rooms WHERE server_id = $1 AND normalized_path = $2 FOR UPDATE`,
      [params.serverId, params.normalizedPath],
    );
    if (verifyRoom) {
      if (
        Number(verifyRoom.commit_seq) !== params.expectedSeq ||
        Number(verifyRoom.session_epoch) !== params.expectedEpoch ||
        verifyRoom.active_key !== params.expectedKey
      ) {
        await releaseOnlyOfficeCommitClaim(tx, params.serverId, params.normalizedPath, params.ownerToken);
        return { ok: false, reason: 'stale_version' as const };
      }
    }

    return { ok: true as const };
  };

  if (typeof (db as any).transaction === 'function') {
    return await (db as any).transaction(executeClaim);
  }
  return await executeClaim(db);
}

export async function commitOnlyOfficeRoom(
  db: Database,
  params: {
    serverId: string;
    normalizedPath: string;
    ownerToken: string;
    expectedSeq: number;
    expectedEpoch: number;
    newState: {
      currentConfirmedHash?: string;
      committedHash?: string;
      lastForceSavedHash?: string | null;
      activeKey: string;
      sessionEpoch: number;
      commitSeq: number;
      active?: boolean;
      updatedAt: number;
    };
  },
): Promise<{ ok: boolean; changes: number }> {
  const executeCommit = async (tx: Database) => {
    // 1. Lock and verify that the current active journal claim belongs to this owner
    const journal = await tx.queryOne<OnlyOfficeCommitJournalRow>(
      `SELECT * FROM onlyoffice_commit_journal WHERE server_id = $1 AND normalized_path = $2 FOR UPDATE`,
      [params.serverId, params.normalizedPath],
    );
    if (!journal) {
      return { ok: false, changes: 0 };
    }
    const jOwner =
      journal.owner_token ||
      (journal.phase?.startsWith('intent:')
        ? journal.phase.slice(7)
        : journal.phase?.startsWith('terminal:')
          ? journal.phase.slice(9)
          : '');
    if (!params.ownerToken || jOwner !== params.ownerToken) {
      return { ok: false, changes: 0 };
    }
    if (
      Number(journal.expected_seq) !== params.expectedSeq ||
      Number(journal.session_epoch) !== params.expectedEpoch
    ) {
      return { ok: false, changes: 0 };
    }

    // 2. Lock and verify room
    const room = await tx.queryOne<OnlyOfficeRoomRow>(
      `SELECT * FROM onlyoffice_rooms WHERE server_id = $1 AND normalized_path = $2 FOR UPDATE`,
      [params.serverId, params.normalizedPath],
    );
    if (room) {
      if (
        Number(room.commit_seq) !== params.expectedSeq ||
        Number(room.session_epoch) !== params.expectedEpoch
      ) {
        return { ok: false, changes: 0 };
      }
    }

    const confirmedHash = params.newState.currentConfirmedHash ?? '';
    const committedHash = params.newState.committedHash ?? '';
    const isActive = params.newState.active !== false;

    // 3. Conditional update on onlyoffice_rooms guarded by expectedSeq, expectedEpoch and ownerToken
    const updateRes = await tx.execute(
      `UPDATE onlyoffice_rooms SET
         current_confirmed_hash = $3,
         committed_hash = $4,
         last_force_saved_hash = $5,
         active_key = $6,
         session_epoch = $7,
         commit_seq = $8,
         active = $9,
         updated_at = $10
       WHERE server_id = $1 AND normalized_path = $2
         AND commit_seq = $11 AND session_epoch = $12
         AND EXISTS (
           SELECT 1 FROM onlyoffice_commit_journal
           WHERE server_id = $1 AND normalized_path = $2 AND (owner_token = $13 OR phase = $14 OR phase LIKE $15)
         )`,
      [
        params.serverId,
        params.normalizedPath,
        confirmedHash,
        committedHash,
        params.newState.lastForceSavedHash,
        params.newState.activeKey,
        params.newState.sessionEpoch,
        params.newState.commitSeq,
        isActive,
        params.newState.updatedAt,
        params.expectedSeq,
        params.expectedEpoch,
        params.ownerToken,
        `intent:${params.ownerToken}`,
        `%${params.ownerToken}%`,
      ],
    );

    if (updateRes.changes === 0) {
      if (!room) {
        // First room creation insert if absent
        const insRes = await tx.execute(
          `INSERT INTO onlyoffice_rooms (
             server_id, normalized_path, current_confirmed_hash, committed_hash,
             last_force_saved_hash, active_key, session_epoch, commit_seq, active, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT DO NOTHING`,
          [
            params.serverId,
            params.normalizedPath,
            confirmedHash,
            committedHash,
            params.newState.lastForceSavedHash,
            params.newState.activeKey,
            params.newState.sessionEpoch,
            params.newState.commitSeq,
            isActive,
            params.newState.updatedAt,
          ],
        );
        if (insRes.changes === 0) {
          return { ok: false, changes: 0 };
        }
      } else {
        return { ok: false, changes: 0 };
      }
    }

    // 4. Delete journal record only for this owner
    await releaseOnlyOfficeCommitClaim(tx, params.serverId, params.normalizedPath, params.ownerToken);

    return { ok: true, changes: 1 };
  };

  if (typeof (db as any).transaction === 'function') {
    return await (db as any).transaction(executeCommit);
  }
  return await executeCommit(db);
}

export async function releaseOnlyOfficeCommitClaim(
  db: Database,
  serverId: string,
  normalizedPath: string,
  ownerToken?: string,
): Promise<void> {
  if (ownerToken) {
    await db.execute(
      `DELETE FROM onlyoffice_commit_journal
       WHERE server_id = $1 AND normalized_path = $2
         AND (owner_token = $3 OR phase = $4 OR phase LIKE $5)`,
      [serverId, normalizedPath, ownerToken, `intent:${ownerToken}`, `%${ownerToken}%`],
    );
  } else {
    // Without an ownerToken, only expired (lease > 30s) or ownerless journal records may be cleared
    const expiryCutoff = Date.now() - 30000;
    await db.execute(
      `DELETE FROM onlyoffice_commit_journal
       WHERE server_id = $1 AND normalized_path = $2
         AND (updated_at <= $3 OR owner_token = '' OR owner_token IS NULL)`,
      [serverId, normalizedPath, expiryCutoff],
    );
  }
}

export async function recordOnlyOfficeCommitJournalRecord(
  db: Database,
  entry: OnlyOfficeCommitJournalRow,
): Promise<void> {
  await db.execute(
    `INSERT INTO onlyoffice_commit_journal (
       server_id, normalized_path, room_key, target_hash, session_epoch, phase, owner_token, expected_seq, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (server_id, normalized_path) DO UPDATE SET
       room_key = EXCLUDED.room_key,
       target_hash = EXCLUDED.target_hash,
       session_epoch = EXCLUDED.session_epoch,
       phase = EXCLUDED.phase,
       owner_token = EXCLUDED.owner_token,
       expected_seq = EXCLUDED.expected_seq,
       updated_at = EXCLUDED.updated_at`,
    [
      entry.server_id,
      entry.normalized_path,
      entry.room_key,
      entry.target_hash,
      entry.session_epoch,
      entry.phase || 'intent',
      entry.owner_token || '',
      entry.expected_seq || 0,
      entry.updated_at,
    ],
  );
}

export async function getOnlyOfficeCommitJournalRecord(
  db: Database,
  serverId: string,
  normalizedPath: string,
): Promise<OnlyOfficeCommitJournalRow | null> {
  const row = await db.queryOne<OnlyOfficeCommitJournalRow>(
    `SELECT server_id, normalized_path, room_key, target_hash, session_epoch, phase, owner_token, expected_seq, updated_at
     FROM onlyoffice_commit_journal
     WHERE server_id = $1 AND normalized_path = $2`,
    [serverId, normalizedPath],
  );
  if (!row) return null;
  return {
    ...row,
    session_epoch: Number(row.session_epoch),
    expected_seq: row.expected_seq !== undefined ? Number(row.expected_seq) : 0,
    updated_at: Number(row.updated_at),
  };
}

export async function clearOnlyOfficeCommitJournalRecord(
  db: Database,
  serverId: string,
  normalizedPath: string,
  ownerToken?: string,
): Promise<void> {
  return releaseOnlyOfficeCommitClaim(db, serverId, normalizedPath, ownerToken);
}

