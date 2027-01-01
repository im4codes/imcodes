import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { isMigrationFile } from '../src/db/migrate.js';
import { signJwt, sha256Hex, verifyJwt } from '../src/security/crypto.js';
import { resolveOnlyOfficeJwtSecret } from '../src/routes/onlyoffice.js';
import { issueSharedMachineAuthority } from '../src/share/shared-machine-authority.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER, SHARED_MACHINE_AUTHORITY_TYPE } from '../../shared/shared-machine-authority.js';
import {
  LocalCloudDocStorage,
  type CloudDocStorage,
} from '../src/storage/cloud-doc-storage.js';
import { buildCloudDocBytesFromContent } from '../src/services/cloud-doc-content.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  EnterpriseSchemaGuardError,
} from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import {
  listRecentDocumentsRaw,
  type CloudDocFolderRow,
  type CloudDocRow,
  type CloudDocShareRow,
  type RecentDocumentRow,
} from '../src/db/cloud-docs.js';
import {
  CLOUD_DOC_BLANK_TYPES,
  CLOUD_DOCS_MAX_UPLOAD_BYTES,
  isConvertTargetType,
} from '../../shared/cloud-docs.js';

const JWT_KEY = 'cloud-docs-test-signing-key-32chars-minimum!';
const OO_SECRET = 'cloud-docs-onlyoffice-jwt-secret-32chars!';

export interface InMemoryTransactionTrace {
  id: string;
  tx: Database;
  queries: Array<{ sql: string; params?: unknown[] }>;
  executes: Array<{ sql: string; params?: unknown[] }>;
  committed: boolean;
  rolledBack: boolean;
  error?: unknown;
}

function createInMemoryCloudDocsDb() {
  const users = new Map<string, { id: string; username: string; display_name: string; status: string; sessions_valid_after: number; is_admin: boolean }>([
    ['owner-1', { id: 'owner-1', username: 'alice', display_name: 'Alice', status: 'active', sessions_valid_after: 0, is_admin: false }],
    ['user-bob', { id: 'user-bob', username: 'bob', display_name: 'Bob', status: 'active', sessions_valid_after: 0, is_admin: false }],
    ['user-carol', { id: 'user-carol', username: 'carol', display_name: 'Carol', status: 'active', sessions_valid_after: 0, is_admin: false }],
  ]);
  const teams = new Map<string, { id: string; name: string; owner_id: string }>([
    ['team-1', { id: 'team-1', name: 'Ops Group', owner_id: 'owner-1' }],
  ]);
  const servers = new Map<string, { id: string; name: string; user_id: string; team_id: string | null; token_hash?: string; node_role?: string; revoked_at?: number | null }>([
    ['srv-1', { id: 'srv-1', name: 'Build Node 1', user_id: 'owner-1', team_id: 'team-1', token_hash: sha256Hex('srv-1-secret'), node_role: NODE_ROLE.FULL, revoked_at: null }],
    ['srv-ctrl', { id: 'srv-ctrl', name: 'Controlled Node 1', user_id: 'owner-1', team_id: 'team-1', token_hash: sha256Hex('srv-ctrl-secret'), node_role: NODE_ROLE.CONTROLLED, revoked_at: null }],
  ]);
  const sessions = new Map<string, { server_id: string; name: string; project_name: string }>([
    ['srv-1:main-shared', { server_id: 'srv-1', name: 'main-shared', project_name: 'demo-proj' }],
  ]);
  const sessionShares: Array<{
    id: string;
    server_id: string;
    session_name: string;
    target_user_id: string;
    role: 'viewer' | 'participant';
    created_by: string;
    created_at: number;
    updated_at: number;
    expires_at: number | null;
    revoked_at: number | null;
  }> = [];
  const teamMembers = new Map<string, string>([
    ['team-1:owner-1', 'owner'],
    ['team-1:user-bob', 'member'],
  ]);
  const folders = new Map<string, CloudDocFolderRow>();
  const docs = new Map<string, CloudDocRow>();
  const recents = new Map<string, RecentDocumentRow>();
  const shares = new Map<string, CloudDocShareRow>();
  const editorSessions = new Map<string, {
    doc_id: string;
    session_key: string;
    session_id: string;
    engine: string;
    status: string;
    room_id?: string | null;
    policy_v: number;
    expires_at: number;
    last_seen_at: number;
  }>();
  const wopiLocks = new Map<string, {
    file_id: string;
    doc_id: string | null;
    lock_id: string;
    lock_instance_id?: string | null;
    base_version: number | null;
    expires_at: number;
    updated_at: number;
  }>();
  const documentShares: Array<{
    id: string;
    server_id: string;
    target_kind: 'file' | 'folder';
    target_path: string;
    share_mode: 'user' | 'team';
    target_user_id: string;
    role: 'viewer' | 'editor';
    allow_download: boolean;
    participant_label: string | null;
    expires_at: number | null;
    revoked_at: number | null;
    redeemed_by_user_id: string | null;
    updated_at: number;
  }> = [];

  let failNextDocInsertMode: 'none' | 'pre_commit' | 'ambiguous' = 'none';
  let failNextDocCommitMode: 'none' | 'pre_commit' | 'ambiguous' = 'none';
  let appliedEeMigration = 0;

  const db: Database = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.includes('FROM teams t JOIN team_members tm ON tm.team_id = t.id WHERE tm.user_id = $1')) {
        const userId = params[0] as string;
        const result: Array<{ id: string; name: string; role: string }> = [];
        for (const [key, role] of teamMembers.entries()) {
          const [tid, uid] = key.split(':');
          if (uid === userId && tid && teams.has(tid)) {
            result.push({ id: tid, name: teams.get(tid)!.name, role });
          }
        }
        return result.sort((a, b) => a.name.localeCompare(b.name)) as unknown as T[];
      }

      if (s.includes('FROM cloud_doc_shares WHERE target_kind = $1 AND target_id = $2 AND revoked_at IS NULL')) {
        const [targetKind, targetId] = params as [string, string];
        return [...shares.values()]
          .filter((r) => r.target_kind === targetKind && r.target_id === targetId && r.revoked_at === null)
          .sort((a, b) => Number(b.created_at) - Number(a.created_at)) as unknown as T[];
      }

      if (s.includes("FROM cloud_doc_shares WHERE revoked_at IS NULL AND share_mode = 'user' AND target_user_id = $1")) {
        const userId = params[0] as string;
        return [...shares.values()]
          .filter((r) => r.revoked_at === null && r.share_mode === 'user' && r.target_user_id === userId) as unknown as T[];
      }

      if (s.includes("FROM cloud_doc_shares WHERE revoked_at IS NULL AND share_mode = 'team' AND target_team_id = $1")) {
        const teamId = params[0] as string;
        return [...shares.values()]
          .filter((r) => r.revoked_at === null && r.share_mode === 'team' && r.target_team_id === teamId) as unknown as T[];
      }

      if (s.includes("FROM cloud_doc_shares WHERE revoked_at IS NULL AND share_mode = 'team' AND target_team_id = ANY($1::text[])")) {
        const teamIds = new Set((params[0] as string[]) ?? []);
        return [...shares.values()]
          .filter((r) => r.revoked_at === null && r.share_mode === 'team' && r.target_team_id && teamIds.has(r.target_team_id)) as unknown as T[];
      }

      if (s === 'SELECT DISTINCT user_id FROM cloud_doc_folders WHERE id = ANY($1::text[])') {
        const ids = new Set((params[0] as string[]) ?? []);
        const ownerIds = [...new Set([...folders.values()].filter((f) => ids.has(f.id)).map((f) => f.user_id))];
        return ownerIds.map((user_id) => ({ user_id })) as unknown as T[];
      }

      if (s === 'SELECT DISTINCT user_id FROM cloud_docs WHERE id = ANY($1::text[])') {
        const ids = new Set((params[0] as string[]) ?? []);
        const ownerIds = [...new Set([...docs.values()].filter((d) => ids.has(d.id)).map((d) => d.user_id))];
        return ownerIds.map((user_id) => ({ user_id })) as unknown as T[];
      }

      if (s.includes('FROM users WHERE id = ANY($1::text[])')) {
        const ids = new Set((params[0] as string[]) ?? []);
        return [...users.values()].filter((u) => ids.has(u.id)) as unknown as T[];
      }

      if (s.includes('FROM cloud_doc_folders WHERE user_id = ANY($1::text[])')) {
        const userIds = new Set((params[0] as string[]) ?? []);
        return [...folders.values()]
          .filter((f) => userIds.has(f.user_id))
          .sort((a, b) => a.name.localeCompare(b.name)) as unknown as T[];
      }

      if (s.includes('FROM cloud_docs WHERE user_id = ANY($1::text[])')) {
        const userIds = new Set((params[0] as string[]) ?? []);
        return [...docs.values()]
          .filter((d) => userIds.has(d.user_id))
          .sort((a, b) => Number(b.updated_at) - Number(a.updated_at)) as unknown as T[];
      }

      if (s.includes('FROM cloud_doc_folders WHERE user_id = $1 AND parent_id = ANY($2::text[])')) {
        const [userId, parentIds] = params as [string, string[]];
        const parentSet = new Set(parentIds ?? []);
        return [...folders.values()]
          .filter((f) => f.user_id === userId && f.parent_id !== null && parentSet.has(f.parent_id))
          .sort((a, b) => a.id.localeCompare(b.id)) as unknown as T[];
      }

      if (s.includes('FROM cloud_docs WHERE user_id = $1 AND folder_id = ANY($2::text[])')) {
        const [userId, folderIds] = params as [string, string[]];
        const folderSet = new Set(folderIds ?? []);
        return [...docs.values()]
          .filter((d) => d.user_id === userId && d.folder_id !== null && folderSet.has(d.folder_id))
          .sort((a, b) => a.id.localeCompare(b.id)) as unknown as T[];
      }

      if (s.includes('FROM cloud_doc_folders WHERE user_id = $1')) {
        const userId = params[0] as string;
        return [...folders.values()]
          .filter((f) => f.user_id === userId)
          .sort((a, b) => a.name.localeCompare(b.name)) as unknown as T[];
      }

      if (s.includes('FROM cloud_docs WHERE user_id = $1')) {
        const userId = params[0] as string;
        return [...docs.values()]
          .filter((d) => d.user_id === userId)
          .sort((a, b) => Number(b.updated_at) - Number(a.updated_at)) as unknown as T[];
      }

      if (s.includes('FROM recent_documents WHERE user_id = $1')) {
        const [userId, limit] = params as [string, number];
        const enforcesOnlyOfficeMdGuard =
          s.includes('opened_with_onlyoffice = TRUE')
          && s.includes("LIKE '%.md'")
          && s.includes("'text/markdown'");
        return [...recents.values()]
          .filter((r) => {
            if (r.user_id !== userId) return false;
            if (!enforcesOnlyOfficeMdGuard) return true;
            if (r.opened_with_onlyoffice === true) return true;
            const fp = String(r.file_path ?? '').trim().toLowerCase();
            const title = String(r.title ?? '').trim().toLowerCase();
            const mime = String(r.mime_type ?? '').trim().toLowerCase();
            const isMd = fp.endsWith('.md')
              || title.endsWith('.md')
              || mime === 'text/markdown'
              || mime.startsWith('text/markdown;')
              || mime.startsWith('text/markdown ');
            return !isMd;
          })
          .sort((a, b) => Number(b.last_opened_at) - Number(a.last_opened_at))
          .slice(0, limit ?? 50) as unknown as T[];
      }

      if (s.includes('FROM session_shares')) {
        const [now, userId, serverId, sessionName] = params as [number, string, string, string];
        return sessionShares
          .filter((r) =>
            r.revoked_at === null &&
            (r.expires_at === null || r.expires_at > now) &&
            r.target_user_id === userId &&
            r.server_id === serverId &&
            r.session_name === sessionName,
          )
          .map((r) => ({ target_kind: 'main', ...r })) as unknown as T[];
      }

      if (s.includes('FROM server_shares') || s.includes('FROM sub_session_shares')) {
        return [] as T[];
      }

      if (s.includes('FROM team_members WHERE user_id = $1')) {
        const userId = params[0] as string;
        const rows: Array<{ team_id: string }> = [];
        for (const key of teamMembers.keys()) {
          const [tid, uid] = key.split(':');
          if (uid === userId && tid) rows.push({ team_id: tid });
        }
        return rows as unknown as T[];
      }

      if (s.includes('FROM cloud_doc_wopi_locks WHERE doc_id = $1')) {
        const [docId, now] = params as [string, number];
        return [...wopiLocks.values()].filter((r) => r.doc_id === docId && Number(r.expires_at) > now) as unknown as T[];
      }

      if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1')) {
        const [docId, now] = params as [string, number];
        return [...editorSessions.values()].filter((r) => r.doc_id === docId && r.status !== 'closed' && Number(r.expires_at) > now) as unknown as T[];
      }
      if (s.startsWith("UPDATE cloud_doc_editor_sessions SET status = 'closed'")) {
        const [docId, roomId] = params as [string, string];
        const out: T[] = [];
        for (const r of editorSessions.values()) {
          if (r.doc_id === docId && (r.room_id === roomId || r.session_key === roomId || r.engine === roomId) && r.status !== 'closed') {
            r.status = 'closed';
            out.push(r as unknown as T);
          }
        }
        return out;
      }

      if (s.includes('FROM document_shares WHERE server_id = $1')) {
        const [serverId, now, userId] = params as [string, number, string];
        return documentShares.filter((r) =>
          r.server_id === serverId
          && r.revoked_at === null
          && (r.expires_at === null || r.expires_at > now)
          && (
            r.target_user_id === userId
            || r.redeemed_by_user_id === userId
            || r.target_user_id === '*'
            || r.target_user_id.startsWith('team:')
          ),
        ) as unknown as T[];
      }

      return [] as T[];
    },

    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.includes("to_regclass('_migrations')")) {
        return { rel: '_migrations' } as unknown as T;
      }

      if (s.includes('pg_advisory_xact_lock')) {
        return { pg_advisory_xact_lock: '' } as unknown as T;
      }

      if (s.includes('from _migrations') || s.includes('FROM _migrations')) {
        return (appliedEeMigration > 0
          ? { ee_count: appliedEeMigration, min_ee: 1, max_ee: appliedEeMigration }
          : { ee_count: 0, min_ee: null, max_ee: 0 }) as unknown as T;
      }

      // User lookup (exact match or resolveUserByIdentifier)
      if (s.includes('WHERE id = $1 OR lower(username) = lower($1)')) {
        const ident = String(params[0] ?? '').toLowerCase();
        const byId = users.get(params[0] as string);
        if (byId) return byId as unknown as T | null;
        const byName = [...users.values()].find((row) => (row.username ?? '').toLowerCase() === ident);
        return (byName ?? null) as unknown as T | null;
      }

      if (s.includes('FROM users WHERE id = $1')) {
        const u = users.get(params[0] as string);
        return (u ?? null) as unknown as T | null;
      }

      if (s === 'SELECT name FROM teams WHERE id = $1') {
        const tm = teams.get(params[0] as string);
        return (tm ? { name: tm.name } : null) as unknown as T | null;
      }

      if (s.includes("FROM cloud_doc_shares WHERE target_kind = $1 AND target_id = $2 AND share_mode = 'team'")) {
        const [targetKind, targetId, teamId] = params as [string, string, string];
        const row = [...shares.values()].find(
          (r) => r.revoked_at === null && r.target_kind === targetKind && r.target_id === targetId && r.share_mode === 'team' && r.target_team_id === teamId,
        );
        return (row ?? null) as unknown as T | null;
      }

      if (s.includes("FROM cloud_doc_shares WHERE target_kind = $1 AND target_id = $2 AND share_mode = 'user'")) {
        const [targetKind, targetId, userId] = params as [string, string, string];
        const row = [...shares.values()].find(
          (r) => r.revoked_at === null && r.target_kind === targetKind && r.target_id === targetId && r.share_mode === 'user' && r.target_user_id === userId,
        );
        return (row ?? null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_doc_shares WHERE id = $1')) {
        const row = shares.get(params[0] as string);
        return (row ? { ...row } : null) as unknown as T | null;
      }

      // Daemon server bearer token lookup (resolveBearerOutcome)
      if (s.includes('token_hash') && s.includes('node_role') && s.includes('FROM servers WHERE id = $1')) {
        const srv = servers.get(params[0] as string);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        return {
          token_hash: srv.token_hash ?? '',
          user_id: srv.user_id,
          node_role: srv.node_role ?? NODE_ROLE.FULL,
          revoked_at: srv.revoked_at ?? null,
          owner_status: owner?.status ?? null,
        } as unknown as T;
      }

      // Session existence & project binding (shared-machine-authority / tab-sharing)
      if (s.includes('SELECT EXISTS (SELECT 1 FROM sessions WHERE server_id = $1 AND name = $2)')) {
        const [serverId, name] = params as [string, string];
        return { exists: sessions.has(`${serverId}:${name}`) } as unknown as T;
      }
      if (s === 'SELECT project_name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1') {
        const [serverId, name] = params as [string, string];
        const sess = sessions.get(`${serverId}:${name}`);
        return (sess ? { project_name: sess.project_name } : null) as unknown as T | null;
      }
      if (s.includes('AS actor_status') && s.includes('AS owner_status') && !s.includes('FROM servers WHERE id = $1')) {
        const [actorId, serverId] = params as [string, string];
        const actor = users.get(actorId);
        const srv = servers.get(serverId);
        const owner = srv ? users.get(srv.user_id) : undefined;
        return {
          actor_status: actor?.status ?? null,
          owner_status: owner?.status ?? null,
        } as unknown as T;
      }

      // Server name lookup
      if (s === 'SELECT name FROM servers WHERE id = $1') {
        const srv = servers.get(params[0] as string);
        return (srv ? { name: srv.name } : null) as unknown as T | null;
      }

      // resolveEffectiveDocumentAccess server & owner lookup
      if (s.includes('FROM servers WHERE id = $1') && s.includes('owner_status')) {
        const srv = servers.get(params[0] as string);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(params[1] as string) : undefined;
        return {
          id: srv.id,
          user_id: srv.user_id,
          owner_status: owner?.status ?? null,
          actor_status: actor?.status ?? null,
        } as unknown as T;
      }

      // isUserInServerTeam / resolveServerMembershipRole
      if (
        (s.includes('SELECT tm.role') && s.includes('FROM machine_groups mg') && s.includes('JOIN team_members tm')) ||
        (s.includes('SELECT tm.role') && s.includes('FROM servers s') && s.includes('JOIN team_members tm')) ||
        (s.includes('FROM servers s') && s.includes('WHERE s.id = $1'))
      ) {
        const [serverId, userId] = params as [string, string];
        const srv = servers.get(serverId);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        const actor = users.get(userId);
        const teamRole = srv.team_id ? (teamMembers.get(`${srv.team_id}:${userId}`) ?? null) : null;
        if (s.includes('SELECT tm.role') && !s.includes('team_role')) {
          return (teamRole ? { role: teamRole } : null) as unknown as T | null;
        }
        return {
          user_id: srv.user_id,
          team_id: srv.team_id,
          owner_status: owner?.status ?? null,
          actor_status: actor?.status ?? null,
          team_role: teamRole,
        } as unknown as T;
      }

      if (s.includes('FROM cloud_doc_folders WHERE id = $1 AND user_id = $2')) {
        const [id, userId] = params as [string, string];
        const f = folders.get(id);
        return (f && f.user_id === userId ? { ...f } : null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_doc_folders WHERE id = $1') && !s.includes('user_id = $2')) {
        const f = folders.get(params[0] as string);
        return (f ? { ...f } : null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_docs WHERE id = $1 AND user_id = $2')) {
        const [id, userId] = params as [string, string];
        const d = docs.get(id);
        return (d && d.user_id === userId ? { ...d } : null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_docs WHERE id = $1') && !s.includes('user_id = $2')) {
        const d = docs.get(params[0] as string);
        return (d ? { ...d } : null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_doc_wopi_locks WHERE file_id = $1')) {
        const [fileId] = params as [string];
        const row = wopiLocks.get(fileId);
        return (row ? { ...row } : null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2 AND session_id = $3')) {
        const [docId, sessionKey, sessionId] = params as [string, string, string];
        const row = editorSessions.get(`${docId}:${sessionKey}:${sessionId}`);
        return (row ? { ...row } : null) as unknown as T | null;
      }

      if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2') && s.includes('LIMIT 1')) {
        const [docId, sessionKey] = params as [string, string];
        const row = [...editorSessions.values()].find(
          (r) => r.doc_id === docId && r.session_key === sessionKey && r.status !== 'closed' && r.room_id,
        );
        return (row ? { ...row } : null) as unknown as T | null;
      }

      if (s.startsWith('UPDATE cloud_doc_editor_sessions SET status =')) {
        const [docId, sessionKey, sessionId, now] = params as [string, string, string, number];
        const key = `${docId}:${sessionKey}:${sessionId}`;
        const row = editorSessions.get(key);
        if (row && row.status !== 'closed' && Number(row.expires_at) > now) {
          row.status = 'room_active';
          row.last_seen_at = now;
          return { ...row } as unknown as T;
        }
        return null;
      }

      if (s.includes('FROM cloud_doc_rollout_state')) {
        return { wopi_db_locks_ready: false, updated_at: '0' } as unknown as T;
      }

      if (s.startsWith('INSERT INTO cloud_docs')) {
        const mode = failNextDocInsertMode;
        failNextDocInsertMode = 'none';
        if (mode === 'pre_commit') {
          const err = new Error('simulated_db_pre_commit_failure') as Error & { code: string };
          err.code = '23505';
          throw err;
        }
        const [
          id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
          storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source,
          created_at, updated_at, last_opened_at,
        ] = params as [
          string, string, string | null, string, string, string, number, string,
          string, number, 'auto' | 'pin' | 'exclude', string, 'auto' | 'manual',
          number, number, number | null,
        ];
        const row: CloudDocRow = {
          id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256,
          storage_key, doc_version, ai_index_mode, ai_summary, ai_summary_source,
          created_at, updated_at, last_opened_at,
        };
        docs.set(id, row);
        if (mode === 'ambiguous') {
          throw new Error('simulated_post_commit_connection_drop');
        }
        return { ...row } as unknown as T;
      }

      if (s.startsWith('UPDATE cloud_docs SET storage_key = $1')) {
        const mode = failNextDocCommitMode;
        failNextDocCommitMode = 'none';
        if (mode === 'pre_commit') {
          const err = new Error('simulated_db_pre_commit_failure') as Error & { code: string };
          err.code = '22P02';
          throw err;
        }
        const [
          storage_key,
          size_bytes,
          content_sha256,
          doc_version,
          updated_at,
          id,
          userId,
          expectedVersion,
        ] = params as [string, number, string, number, number, string, string, number];
        const row = docs.get(id);
        if (!row || row.user_id !== userId || Number(row.doc_version) !== expectedVersion) {
          return null;
        }
        row.storage_key = storage_key;
        row.size_bytes = size_bytes;
        row.content_sha256 = content_sha256;
        row.doc_version = doc_version;
        row.updated_at = updated_at;
        const setPart = s.slice(s.indexOf('SET ') + 4, s.indexOf(' WHERE '));
        const nameMatch = /\bname = \$(\d+)/.exec(setPart);
        if (nameMatch) row.name = params[Number(nameMatch[1]) - 1] as string;
        const extMatch = /\bext = \$(\d+)/.exec(setPart);
        if (extMatch) row.ext = params[Number(extMatch[1]) - 1] as string;
        const mimeMatch = /\bmime_type = \$(\d+)/.exec(setPart);
        if (mimeMatch) row.mime_type = params[Number(mimeMatch[1]) - 1] as string;
        const folderMatch = /\bfolder_id = \$(\d+)/.exec(setPart);
        if (folderMatch) row.folder_id = params[Number(folderMatch[1]) - 1] as string | null;
        const autoSummaryMatch = /\bai_summary = CASE WHEN ai_summary_source = 'auto'.*? THEN \$(\d+)/.exec(setPart);
        if (autoSummaryMatch && (row.ai_summary_source ?? 'auto') === 'auto') {
          row.ai_summary = params[Number(autoSummaryMatch[1]) - 1] as string;
        }
        if (mode === 'ambiguous') {
          throw new Error('simulated_post_commit_returning_failure');
        }
        return { ...row } as unknown as T;
      }

      if (s.startsWith('UPDATE cloud_docs SET ')) {
        const whereIdx = s.indexOf(' WHERE ');
        const setPart = s.slice(s.indexOf('SET ') + 4, whereIdx);
        const wherePart = s.slice(whereIdx + 7);
        const idMatch = /\bid = \$(\d+)/.exec(wherePart);
        const userMatch = /\buser_id = \$(\d+)/.exec(wherePart);
        const verMatch = /\bdoc_version = \$(\d+)/.exec(wherePart);
        const id = params[Number(idMatch![1]) - 1] as string;
        const row = docs.get(id);
        if (!row) return null;
        if (userMatch && row.user_id !== (params[Number(userMatch[1]) - 1] as string)) return null;
        if (verMatch && Number(row.doc_version) !== (params[Number(verMatch[1]) - 1] as number)) return null;
        for (const m of setPart.matchAll(/(\w+) = \$(\d+)/g)) {
          const col = m[1]!;
          const val = params[Number(m[2]) - 1];
          (row as unknown as Record<string, unknown>)[col] = val;
        }
        if (setPart.includes('write_lease_token = NULL')) {
          row.write_lease_token = null;
          row.write_lease_expires_at = null;
        }
        return { ...row } as unknown as T;
      }

      if (s.startsWith('UPDATE cloud_doc_folders SET ')) {
        const whereIdx = s.indexOf(' WHERE ');
        const setPart = s.slice(s.indexOf('SET ') + 4, whereIdx);
        const wherePart = s.slice(whereIdx + 7);
        const idMatch = /\bid = \$(\d+)/.exec(wherePart);
        const userMatch = /\buser_id = \$(\d+)/.exec(wherePart);
        const id = params[Number(idMatch![1]) - 1] as string;
        const userId = params[Number(userMatch![1]) - 1] as string;
        const row = folders.get(id);
        if (!row || row.user_id !== userId) return null;
        for (const m of setPart.matchAll(/(\w+) = \$(\d+)/g)) {
          const col = m[1]!;
          const val = params[Number(m[2]) - 1];
          (row as unknown as Record<string, unknown>)[col] = val;
        }
        return { ...row } as unknown as T;
      }

      if (s.includes('FROM recent_documents WHERE user_id = $1 AND source_key = $2')) {
        const [userId, sourceKey] = params as [string, string];
        return (recents.get(`${userId}:${sourceKey}`) ?? null) as unknown as T | null;
      }

      return null;
    },

    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.startsWith('INSERT INTO cloud_doc_folders')) {
        const [id, user_id, parent_id, name, created_at, updated_at] = params as [string, string, string | null, string, number, number];
        folders.set(id, { id, user_id, parent_id, name, created_at, updated_at });
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_doc_folders SET ai_index_mode = $1')) {
        const [ai_index_mode, updated_at, id, userId] = params as ['auto' | 'pin' | 'exclude', number, string, string];
        const row = folders.get(id);
        if (!row || row.user_id !== userId) return { changes: 0 };
        row.ai_index_mode = ai_index_mode;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_doc_folders')) {
        const [name, parent_id, updated_at, id, userId] = params as [string, string | null, number, string, string];
        const row = folders.get(id);
        if (!row || row.user_id !== userId) return { changes: 0 };
        row.name = name;
        row.parent_id = parent_id;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('DELETE FROM cloud_doc_folders WHERE id = $1 AND user_id = $2')) {
        const [id, userId] = params as [string, string];
        const row = folders.get(id);
        if (!row || row.user_id !== userId) return { changes: 0 };
        folders.delete(id);
        return { changes: 1 };
      }

      if (s.startsWith('INSERT INTO cloud_docs')) {
        if (failNextDocInsert) {
          failNextDocInsert = false;
          throw new Error('simulated_db_insert_failure');
        }
        const [id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256, storage_key, doc_version, created_at, updated_at, last_opened_at] =
          params as [string, string, string | null, string, string, string, number, string, string, number, number, number, number | null];
        docs.set(id, { id, user_id, folder_id, name, ext, mime_type, size_bytes, content_sha256, storage_key, doc_version, created_at, updated_at, last_opened_at });
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_docs SET storage_key = $1')) {
        if (failNextDocCommit) {
          failNextDocCommit = false;
          throw new Error('simulated_db_commit_failure');
        }
        const [storage_key, size_bytes, content_sha256, doc_version, updated_at, id, userId, expectedVersion] =
          params as [string, number, string, number, number, string, string, number];
        const row = docs.get(id);
        if (!row || row.user_id !== userId || Number(row.doc_version) !== expectedVersion) {
          return { changes: 0 };
        }
        row.storage_key = storage_key;
        row.size_bytes = size_bytes;
        row.content_sha256 = content_sha256;
        row.doc_version = doc_version;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_docs SET name = $1')) {
        const [name, ext, mime_type, folder_id, updated_at, id, userId] =
          params as [string, string, string, string | null, number, string, string];
        const row = docs.get(id);
        if (!row || row.user_id !== userId) return { changes: 0 };
        row.name = name;
        row.ext = ext;
        row.mime_type = mime_type;
        row.folder_id = folder_id;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_docs SET ai_index_mode = $1')) {
        const [ai_index_mode, ai_summary, id, userId] = params as ['auto' | 'pin' | 'exclude', string, string, string];
        const row = docs.get(id);
        if (!row || row.user_id !== userId) return { changes: 0 };
        row.ai_index_mode = ai_index_mode;
        row.ai_summary = ai_summary;
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_docs SET last_opened_at = $1 WHERE id = $2')) {
        const [last_opened_at, id] = params as [number, string];
        const row = docs.get(id);
        if (!row) return { changes: 0 };
        row.last_opened_at = last_opened_at;
        return { changes: 1 };
      }

      if (s.startsWith('DELETE FROM cloud_docs WHERE id = $1 AND user_id = $2')) {
        const [id, userId] = params as [string, string];
        const row = docs.get(id);
        if (!row || row.user_id !== userId) return { changes: 0 };
        docs.delete(id);
        return { changes: 1 };
      }

      if (s.startsWith('DELETE FROM recent_documents WHERE cloud_doc_id = $1')) {
        const [docId] = params as [string];
        let changes = 0;
        for (const [k, r] of recents.entries()) {
          if (r.cloud_doc_id === docId) {
            recents.delete(k);
            changes += 1;
          }
        }
        return { changes };
      }

      if (s.startsWith('DELETE FROM cloud_doc_shares WHERE target_kind =')) {
        const isDoc = s.includes("'doc'");
        const targetKind = isDoc ? 'doc' : 'folder';
        const targetId = params[0] as string;
        let changes = 0;
        for (const [k, row] of shares.entries()) {
          if (row.target_kind === targetKind && row.target_id === targetId) {
            shares.delete(k);
            changes += 1;
          }
        }
        return { changes };
      }

      if (s.startsWith('INSERT INTO cloud_doc_shares')) {
        const [id, target_kind, target_id, share_mode, target_team_id, target_user_id, role, allow_download, created_by, created_at, updated_at] =
          params as [string, 'doc' | 'folder', string, 'team' | 'user', string | null, string | null, 'viewer' | 'editor', boolean, string, number, number];
        shares.set(id, {
          id, target_kind, target_id, share_mode, target_team_id, target_user_id,
          role, allow_download, created_by, created_at, updated_at, revoked_at: null,
        });
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_doc_shares SET role = $1, allow_download = $2, updated_at = $3 WHERE id = $4')) {
        const [role, allow_download, updated_at, id] = params as ['viewer' | 'editor', boolean, number, string];
        const row = shares.get(id);
        if (!row) return { changes: 0 };
        row.role = role;
        row.allow_download = allow_download;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_doc_shares SET revoked_at = $1, updated_at = $2 WHERE id = $3 AND revoked_at IS NULL')) {
        const [revoked_at, updated_at, id] = params as [number, number, string];
        const row = shares.get(id);
        if (!row || row.revoked_at !== null) return { changes: 0 };
        row.revoked_at = revoked_at;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('UPDATE cloud_doc_shares SET revoked_at = $1, updated_at = $2 WHERE id = $3 AND created_by = $4')) {
        const [revoked_at, updated_at, id, created_by] = params as [number, number, string, string];
        const row = shares.get(id);
        if (!row || row.created_by !== created_by || row.revoked_at !== null) return { changes: 0 };
        row.revoked_at = revoked_at;
        row.updated_at = updated_at;
        return { changes: 1 };
      }

      if (s.startsWith('INSERT INTO recent_documents')) {
        const [
          id, user_id, source_kind, source_key, server_id, server_name, session_name,
          file_path, cloud_doc_id, title, mime_type, open_mode, last_opened_at, created_at, opened_with_onlyoffice,
        ] = params as [
          string, string, 'server_file' | 'cloud_doc', string, string | null, string | null, string | null,
          string | null, string | null, string, string, 'view' | 'edit', number, number, boolean?,
        ];
        const compositeKey = `${user_id}:${source_key}`;
        const existing = recents.get(compositeKey);
        if (existing) {
          existing.server_name = server_name ?? existing.server_name;
          existing.session_name = session_name ?? existing.session_name;
          existing.title = title;
          existing.mime_type = mime_type;
          existing.open_mode = open_mode;
          existing.open_count = Number(existing.open_count) + 1;
          existing.last_opened_at = last_opened_at;
          existing.opened_with_onlyoffice = Boolean(existing.opened_with_onlyoffice || opened_with_onlyoffice);
        } else {
          recents.set(compositeKey, {
            id, user_id, source_kind, source_key, server_id, server_name, session_name,
            file_path, cloud_doc_id, title, mime_type, open_mode, open_count: 1,
            opened_with_onlyoffice: Boolean(opened_with_onlyoffice),
            last_opened_at, created_at,
          });
        }
        return { changes: 1 };
      }

      if (s.startsWith('DELETE FROM recent_documents WHERE id = $1 AND user_id = $2')) {
        const [id, userId] = params as [string, string];
        for (const [k, r] of recents.entries()) {
          if (r.id === id && r.user_id === userId) {
            recents.delete(k);
            return { changes: 1 };
          }
        }
        return { changes: 0 };
      }

      if (s.startsWith('INSERT INTO cloud_doc_editor_sessions')) {
        const [doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at] = params as [
          string, string, string, string, string, string | null, number, number, number,
        ];
        const key = `${doc_id}:${session_key}:${session_id}`;
        const prev = editorSessions.get(key);
        if (prev?.status === 'closed') return { changes: 1 };
        editorSessions.set(key, {
          doc_id,
          session_key,
          session_id,
          engine,
          status: prev?.status === 'room_active' ? 'room_active' : status,
          room_id: prev?.room_id ?? room_id,
          policy_v,
          expires_at: prev ? Math.max(prev.expires_at, expires_at) : expires_at,
          last_seen_at: prev ? Math.max(prev.last_seen_at, last_seen_at) : last_seen_at,
        });
        return { changes: 1 };
      }
      if (s.startsWith('UPDATE cloud_doc_editor_sessions SET status =')) {
        const [docId, roomId, expires_at, last_seen_at] = params as [string, string, number, number];
        for (const row of editorSessions.values()) {
          if (row.doc_id === docId && (row.room_id === roomId || row.session_key === roomId) && row.status !== 'closed') {
            row.status = 'room_active';
            row.expires_at = Math.max(row.expires_at, expires_at);
            row.last_seen_at = last_seen_at;
          }
        }
        return { changes: 1 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2')) {
        const [docId, sessionKey] = params as [string, string];
        for (const [id, row] of editorSessions.entries()) {
          if (row.doc_id === docId && row.session_key === sessionKey) editorSessions.delete(id);
        }
        return { changes: 1 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND engine = $2')) {
        const [docId, engine] = params as [string, string];
        for (const [id, row] of editorSessions.entries()) {
          if (row.doc_id === docId && row.engine === engine) editorSessions.delete(id);
        }
        return { changes: 1 };
      }
      if (s.startsWith('UPDATE cloud_docs SET write_lease_token = NULL')) {
        const [docId] = params as [string];
        const row = docs.get(docId);
        if (row) {
          row.write_lease_token = null;
          row.write_lease_expires_at = null;
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO cloud_doc_wopi_locks')) {
        const [file_id, doc_id, lock_id, base_version, expires_at, updated_at, lock_instance_id] = params as [
          string, string | null, string, number | null, number, number, string | null,
        ];
        const prev = wopiLocks.get(file_id);
        wopiLocks.set(file_id, {
          file_id,
          doc_id,
          lock_id,
          lock_instance_id: lock_instance_id ?? prev?.lock_instance_id ?? null,
          base_version,
          expires_at,
          updated_at,
        });
        return { changes: 1 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_wopi_locks WHERE file_id = $1')) {
        wopiLocks.delete(params[0] as string);
        return { changes: 1 };
      }

      return { changes: 0 };
    },

    exec: async () => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      const snapshotShares = new Map([...shares].map(([k, v]) => [k, { ...v }]));
      const snapshotDocs = new Map([...docs].map(([k, v]) => [k, { ...v }]));
      const snapshotFolders = new Map([...folders].map(([k, v]) => [k, { ...v }]));
      const snapshotRecents = new Map([...recents].map(([k, v]) => [k, { ...v }]));

      const trace: InMemoryTransactionTrace = {
        id: `tx_${Math.random().toString(36).slice(2, 10)}`,
        tx: null as unknown as Database,
        queries: [],
        executes: [],
        committed: false,
        rolledBack: false,
      };

      const tx: Database = {
        query: async <R = unknown>(sql: string, params: unknown[] = []): Promise<R[]> => {
          trace.queries.push({ sql, params });
          return db.query<R>(sql, params);
        },
        queryOne: async <R = unknown>(sql: string, params: unknown[] = []): Promise<R | null> => {
          trace.queries.push({ sql, params });
          return db.queryOne<R>(sql, params);
        },
        execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
          trace.executes.push({ sql, params });
          return db.execute(sql, params);
        },
        exec: async (sql: string): Promise<void> => {
          trace.executes.push({ sql });
          return db.exec(sql);
        },
        transaction: async <R>(nestedFn: (nestedTx: Database) => Promise<R>): Promise<R> => {
          return nestedFn(tx);
        },
      } as unknown as Database;

      trace.tx = tx;
      transactionTraces.push(trace);

      try {
        const result = await fn(tx);
        trace.committed = true;
        return result;
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('simulated_post_commit_')) {
          trace.committed = true;
          throw err;
        }
        trace.rolledBack = true;
        trace.error = err;
        shares.clear();
        for (const [k, v] of snapshotShares) shares.set(k, { ...v });
        docs.clear();
        for (const [k, v] of snapshotDocs) docs.set(k, { ...v });
        folders.clear();
        for (const [k, v] of snapshotFolders) folders.set(k, { ...v });
        recents.clear();
        for (const [k, v] of snapshotRecents) recents.set(k, { ...v });
        throw err;
      }
    },
  } as unknown as Database;

  const transactionTraces: InMemoryTransactionTrace[] = [];

  return {
    db,
    users,
    teams,
    servers,
    teamMembers,
    folders,
    docs,
    recents,
    shares,
    sessions,
    sessionShares,
    documentShares,
    setFailNextDocInsert: (v: boolean) => { failNextDocInsertMode = v ? 'pre_commit' : 'none'; },
    setFailNextDocInsertMode: (mode: 'none' | 'pre_commit' | 'ambiguous') => { failNextDocInsertMode = mode; },
    setFailNextDocCommit: (v: boolean) => { failNextDocCommitMode = v ? 'pre_commit' : 'none'; },
    setFailNextDocCommitMode: (mode: 'none' | 'pre_commit' | 'ambiguous') => { failNextDocCommitMode = mode; },
    setAppliedEeMigration: (v: number) => { appliedEeMigration = v; },
    getTransactionTraces: () => transactionTraces,
    getLastTransactionTrace: () => transactionTraces[transactionTraces.length - 1] ?? null,
    clearTransactionTraces: () => { transactionTraces.length = 0; },
  };
}

function bearerHeader(userId: string, scope?: string) {
  const token = signJwt(
    scope ? { sub: userId, role: 'member', scope } : { sub: userId, role: 'member' },
    JWT_KEY,
    3600,
  );
  return { Authorization: `Bearer ${token}` };
}

describe('cloud docs & recent documents', () => {
  let tmpDir: string;
  let storage: LocalCloudDocStorage;
  let memDb: ReturnType<typeof createInMemoryCloudDocsDb>;
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-cloud-docs-test-'));
    storage = new LocalCloudDocStorage(tmpDir);
    memDb = createInMemoryCloudDocsDb();
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/coauthoring/CommandService.ashx')) {
        return new Response(JSON.stringify({ error: 1 }), { status: 200 });
      }
      return origFetch(input, init);
    });
    const env: Env = {
      DB: memDb.db,
      DATABASE_URL: 'postgres://localhost/test',
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'test-bot-key',
      SERVER_URL: 'https://app.im.codes',
      ONLYOFFICE_ENABLED: 'true',
      ONLYOFFICE_JWT_SECRET: OO_SECRET,
      ONLYOFFICE_PUBLIC_URL: 'https://app.im.codes/onlyoffice',
      ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice:80',
      IMCODES_CLOUD_DOCS_DIR: tmpDir,
      NODE_ENV: 'test',
    };
    app = buildApp(env, { cloudDocStorage: storage });
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    const b = WsBridge.get('srv-1') as unknown as { daemonWs: unknown; authenticated: boolean };
    b.daemonWs = null;
    b.authenticated = false;
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers migration 105 and configures persistent cloud_docs volume in docker-compose.yml', () => {
    expect(isMigrationFile('105_cloud_docs_and_recent_documents.sql')).toBe(true);
    const migrationSql = fs.readFileSync(
      path.resolve(__dirname, '../src/db/migrations/105_cloud_docs_and_recent_documents.sql'),
      'utf8',
    );
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS cloud_doc_folders');
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS cloud_docs');
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS recent_documents');
    expect(migrationSql).toContain('UNIQUE (user_id, source_key)');

    const compose = fs.readFileSync(path.resolve(__dirname, '../../docker-compose.yml'), 'utf8');
    expect(compose).toContain('IMCODES_CLOUD_DOCS_DIR: /var/lib/imcodes/cloud-docs');
    expect(compose).toContain('cloud_docs:/var/lib/imcodes/cloud-docs');
  });

  it('LocalCloudDocStorage enforces atomic writes, traversal guards, and size limits', async () => {
    await expect(storage.write('../escape', Buffer.from('bad'))).rejects.toThrow(/invalid_storage_key/);
    await expect(storage.write('owner-1/../../escape', Buffer.from('bad'))).rejects.toThrow(/invalid_storage_key/);
    await expect(storage.read('/etc/passwd')).rejects.toThrow(/invalid_storage_key/);

    const oversized = Buffer.alloc(CLOUD_DOCS_MAX_UPLOAD_BYTES + 1, 1);
    await expect(storage.write('owner-1/too_big', oversized)).rejects.toThrow(/file_too_large/);

    const res = await storage.write('owner-1/doc1', Buffer.from('hello world'));
    expect(res.sizeBytes).toBe(11);
    expect(await storage.exists('owner-1/doc1')).toBe(true);
    expect((await storage.read('owner-1/doc1')).toString('utf8')).toBe('hello world');
    await storage.delete('owner-1/doc1');
    await expect(storage.delete('owner-1/doc1')).resolves.toBeUndefined();
  });

  it('handles folder CRUD, blank docx/xlsx/pptx creation, upload validation, and partial-failure rollback', async () => {
    // 1. Folder create + cycle guard + recursive tree delete
    const f1Res = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Specs' }),
    });
    expect(f1Res.status).toBe(201);
    const { folder: f1 } = (await f1Res.json()) as { folder: { id: string; name: string } };

    const f2Res = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Q1', parentId: f1.id }),
    });
    expect(f2Res.status).toBe(201);
    const { folder: f2 } = (await f2Res.json()) as { folder: { id: string } };

    // Prevent circular move (f1 into child f2)
    const cycleRes = await app.request(`/api/cloud-docs/folders/${f1.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: f2.id }),
    });
    expect(cycleRes.status).toBe(400);

    // 2. Create blank docx / xlsx / pptx
    for (const type of ['docx', 'xlsx', 'pptx'] as const) {
      const blankRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, name: `Plan.${type}`, folderId: f2.id }),
      });
      expect(blankRes.status).toBe(201);
      const { doc } = (await blankRes.json()) as { doc: { id: string; name: string; ext: string } };
      expect(doc.name).toBe(`Plan.${type}`);
      expect(doc.ext).toBe(`.${type}`);

      const dlRes = await app.request(`/api/cloud-docs/${doc.id}/download`, {
        headers: bearerHeader('owner-1'),
      });
      expect(dlRes.status).toBe(200);
      const buf = Buffer.from(await dlRes.arrayBuffer());
      expect(buf.subarray(0, 2).toString('utf8')).toBe('PK'); // Valid ZIP/OOXML
    }

    // 3. Partial-failure rollback on DB insert failure during blank doc creation
    memDb.setFailNextDocInsert(true);
    const failRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'ShouldRollback.docx' }),
    });
    expect(failRes.status).toBe(500);
    // Ensure no orphan blob left in owner-1 dir beyond the 3 valid docs
    const ownerFiles = fs.readdirSync(path.join(tmpDir, 'owner-1'));
    expect(ownerFiles).toHaveLength(3);

    // 4. Multipart upload + unsupported/invalid rejection + delete folder cleans storage blobs
    const form = new FormData();
    form.append('file', new File([Buffer.from('# Notes')], 'Notes.md', { type: 'text/markdown' }));
    const upRes = await app.request('/api/cloud-docs/upload', {
      method: 'POST',
      headers: bearerHeader('owner-1'),
      body: form,
    });
    expect(upRes.status).toBe(201);
    const { doc: uploaded } = (await upRes.json()) as { doc: { id: string; name: string } };
    expect(uploaded.name).toBe('Notes.md');

    const badForm = new FormData();
    badForm.append('file', new File([Buffer.from('bin')], 'virus.exe', { type: 'application/octet-stream' }));
    const badUp = await app.request('/api/cloud-docs/upload', {
      method: 'POST',
      headers: bearerHeader('owner-1'),
      body: badForm,
    });
    expect(badUp.status).toBe(400);

    // Recursive folder delete should unlink the 3 docs inside f2
    const delFolder = await app.request(`/api/cloud-docs/folders/${f1.id}`, {
      method: 'DELETE',
      headers: bearerHeader('owner-1'),
    });
    expect(delFolder.status).toBe(200);
    expect(fs.readdirSync(path.join(tmpDir, 'owner-1'))).toHaveLength(1);
  });

  it('enforces cross-user isolation and doc_collaborator refusal', async () => {
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'Private.docx' }),
    });
    const { doc } = (await createRes.json()) as { doc: { id: string } };

    // Bob cannot list, config, download, rename, or delete Alice's cloud doc
    const bobList = await app.request('/api/cloud-docs', { headers: bearerHeader('user-bob') });
    expect(bobList.status).toBe(200);
    expect(((await bobList.json()) as { docs: unknown[] }).docs).toHaveLength(0);

    for (const req of [
      app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, { headers: bearerHeader('user-bob') }),
      app.request(`/api/cloud-docs/${doc.id}/download`, { headers: bearerHeader('user-bob') }),
      app.request(`/api/cloud-docs/${doc.id}`, {
        method: 'PATCH',
        headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hijack.docx' }),
      }),
      app.request(`/api/cloud-docs/${doc.id}`, {
        method: 'DELETE',
        headers: bearerHeader('user-bob'),
      }),
    ]) {
      const r = await req;
      expect(r.status).toBe(404);
    }

    // doc_collaborator token is blocked at middleware boundary (403)
    const collabRes = await app.request('/api/cloud-docs', {
      headers: bearerHeader('user-bob', 'doc_collaborator'),
    });
    expect(collabRes.status).toBe(403);
  });

  it('verifies ONLYOFFICE callback JWT, blocks editor_config replay & SSRF, and performs atomic CAS saves with partial-failure rollback', async () => {
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'Contract.docx' }),
    });
    const { doc } = (await createRes.json()) as { doc: { id: string } };

    const cfgRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('owner-1'),
    });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as {
      enabled: boolean;
      token: string;
      config: { document: { key: string }; editorConfig: { callbackUrl: string } };
    };
    expect(cfg.enabled).toBe(true);
    const callbackUrl = new URL(cfg.config.editorConfig.callbackUrl).pathname;
    const docKey = cfg.config.document.key;
    const ooSecret = resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY });

    // 1. Missing callback JWT -> 401
    const noJwtRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 2, url: 'http://onlyoffice:80/file1', key: docKey }),
    });
    expect(noJwtRes.status).toBe(401);

    // 2. Editor config JWT replay -> 401
    const replayCfgRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 2, url: 'http://onlyoffice:80/file1', key: docKey, token: cfg.token }),
    });
    expect(replayCfgRes.status).toBe(401);

    // 3. Untrusted SSRF download URL -> 400
    const ssrfJwt = signJwt({ status: 2, url: 'http://169.254.169.254/latest/meta-data', key: docKey }, ooSecret, 300);
    const ssrfRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ssrfJwt }),
    });
    expect(ssrfRes.status).toBe(400);

    // 4. DB commit failure rolls back new storage file cleanly without corrupting previous file
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(Buffer.from('edited-v2-failed'), { status: 200 }),
    );
    memDb.setFailNextDocCommit(true);
    const validCbJwt = signJwt({ status: 2, url: 'http://onlyoffice:80/cache/edited.docx', key: docKey }, ooSecret, 300);
    const failCommitRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validCbJwt }),
    });
    expect(failCommitRes.status).toBe(500);
    // Still readable original PK bytes & only 1 file in owner-1 dir!
    const afterFailFiles = fs.readdirSync(path.join(tmpDir, 'owner-1'));
    expect(afterFailFiles).toHaveLength(1);

    // 5. ForceSave (status 6) updates bytes keeping doc_version=1 & refreshes rule summary + schedules LLM summary,
    //    then FinalSave (status 2) bumps doc_version -> 2
    __setLoadedEnterpriseServerPluginForTests({
      runServerTextCompletion: vi.fn().mockResolvedValue({
        text: 'ONLYOFFICE forcesave LLM summary. Dropped extra sentence.',
        model: 'org-model',
      }),
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);
    const forceBytes = await buildCloudDocBytesFromContent('.docx', 'ForceSave paragraph summary.');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(forceBytes, { status: 200 }),
    );
    const forceJwt = signJwt({ status: 6, url: 'http://onlyoffice:80/cache/fs.docx', key: docKey }, ooSecret, 300);
    const forceRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: forceJwt }),
    });
    expect(forceRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(memDb.docs.get(doc.id)?.ai_summary).toBe('ONLYOFFICE forcesave LLM summary.');
    });
    __setLoadedEnterpriseServerPluginForTests(null);

    // Concurrent final saves: one succeeds (200), the stale second sees bumped doc_version (409)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(Buffer.from('final-saved-bytes'), { status: 200 }),
    );
    const finalJwt = signJwt({ status: 2, url: 'http://onlyoffice:80/cache/final.docx', key: docKey }, ooSecret, 300);
    const [cb1, cb2] = await Promise.all([
      app.request(callbackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: finalJwt }),
      }),
      app.request(callbackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: finalJwt }),
      }),
    ]);
    const statuses = [cb1.status, cb2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const dlUpdated = await app.request(`/api/cloud-docs/${doc.id}/download`, {
      headers: bearerHeader('owner-1'),
    });
    expect(await dlUpdated.text()).toBe('final-saved-bytes');
    // Old storage blob was unlinked -> still only 1 blob in owner-1 dir!
    expect(fs.readdirSync(path.join(tmpDir, 'owner-1'))).toHaveLength(1);
  });

  it('auto-records recent documents across cloud docs & server files and enforces real-time permission revocation', async () => {
    memDb.teamMembers.set('team-1:user-bob', 'admin');

    // Attach mock daemon so /api/server/srv-1/onlyoffice/config reads /repo/README.md cleanly
    const bridge = WsBridge.get('srv-1');
    class MockDaemonWs extends EventEmitter {
      readyState = 1;
      send(raw: string, _opts?: unknown, cb?: () => void) {
        cb?.();
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'fs.read') {
          setTimeout(() => {
            this.emit('message', Buffer.from(JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              path: msg.path,
              content: '# Server Readme',
              encoding: 'utf8',
              mtime: Date.now(),
            })), false);
          }, 1);
        }
      }
      close() {}
      ping() {}
    }
    const mockWs = new MockDaemonWs();
    (bridge as unknown as { daemonWs: MockDaemonWs; authenticated: boolean }).daemonWs = mockWs;
    (bridge as unknown as { authenticated: boolean }).authenticated = true;

    // 1. Bob opens server Office file via ONLYOFFICE config -> automatically recorded in Bob's recent_documents
    const srvCfgRes = await app.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/repo/README.docx')}`,
      { headers: bearerHeader('user-bob') },
    );
    expect(srvCfgRes.status).toBe(200);

    // Opening same file again increments openCount rather than duplicating
    await app.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceKind: 'server_file',
        serverId: 'srv-1',
        filePath: '/repo/README.docx',
        title: 'README.docx',
      }),
    });

    // Alice cannot see Bob's recent list
    const aliceRecent = await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') });
    expect(((await aliceRecent.json()) as { items: unknown[] }).items).toHaveLength(0);

    // Bob sees accessible = true and live role
    const bobRecent1 = await app.request('/api/recent-documents', { headers: bearerHeader('user-bob') });
    const body1 = (await bobRecent1.json()) as { items: Array<{ id: string; openCount: number; accessible: boolean; accessReason: string | null; role?: string }> };
    expect(body1.items).toHaveLength(1);
    expect(body1.items[0]!.openCount).toBe(2);
    expect(body1.items[0]!.accessible).toBe(true);
    expect(body1.items[0]!.role).toBe('editor');

    // 2. Owner removes Bob from team -> real-time access immediately flips accessible=false!
    memDb.teamMembers.delete('team-1:user-bob');
    const bobRecent2 = await app.request('/api/recent-documents', { headers: bearerHeader('user-bob') });
    const body2 = (await bobRecent2.json()) as { items: Array<{ id: string; accessible: boolean; accessReason: string | null }> };
    expect(body2.items).toHaveLength(1);
    expect(body2.items[0]!.accessible).toBe(false);
    expect(body2.items[0]!.accessReason).toBe('access_denied');

    // Bob cannot record unauthorized server file
    const unauthRec = await app.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceKind: 'server_file', serverId: 'srv-1', filePath: '/repo/secret.docx' }),
    });
    expect(unauthRec.status).toBe(403);

    // Bob can remove his recent entry, Alice cannot delete Bob's recent entry
    const aliceDelBob = await app.request(`/api/recent-documents/${body2.items[0]!.id}`, {
      method: 'DELETE',
      headers: bearerHeader('owner-1'),
    });
    expect(aliceDelBob.status).toBe(404);

    const bobDel = await app.request(`/api/recent-documents/${body2.items[0]!.id}`, {
      method: 'DELETE',
      headers: bearerHeader('user-bob'),
    });
    expect(bobDel.status).toBe(200);
  });

  it('blocks non-ONLYOFFICE .md previews and disabled-ONLYOFFICE config calls from recent_documents while recording verified ONLYOFFICE .md opens and registering migration 108', async () => {
    expect(isMigrationFile('108_cleanup_non_onlyoffice_md_recent_documents.sql')).toBe(true);
    const mig108Sql = fs.readFileSync(
      path.resolve(__dirname, '../src/db/migrations/108_cleanup_non_onlyoffice_md_recent_documents.sql'),
      'utf8',
    );
    expect(mig108Sql).toContain('ADD COLUMN IF NOT EXISTS opened_with_onlyoffice BOOLEAN NOT NULL DEFAULT FALSE');
    expect(mig108Sql).toContain('DELETE FROM recent_documents');
    expect(mig108Sql).toContain('opened_with_onlyoffice = FALSE');

    const bridge = WsBridge.get('srv-1');
    class MockDaemonWs extends EventEmitter {
      readyState = 1;
      send(raw: string, _opts?: unknown, cb?: () => void) {
        cb?.();
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'fs.read') {
          setTimeout(() => {
            this.emit('message', Buffer.from(JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              path: msg.path,
              content: '# Server Readme',
              encoding: 'utf8',
              mtime: Date.now(),
            })), false);
          }, 1);
        }
      }
      close() {}
      ping() {}
    }
    const mockWs = new MockDaemonWs();
    (bridge as unknown as { daemonWs: MockDaemonWs; authenticated: boolean }).daemonWs = mockWs;
    (bridge as unknown as { authenticated: boolean }).authenticated = true;

    // Create a Markdown Cloud Doc for disabled/fallback tests
    const mdCloudRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'md', name: 'Notes.md' }),
    });
    expect(mdCloudRes.status).toBe(201);
    const { doc: mdCloudDoc } = (await mdCloudRes.json()) as { doc: { id: string } };

    const docxCloudRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'Spec.docx' }),
    });
    expect(docxCloudRes.status).toBe(201);
    const { doc: docxCloudDoc } = (await docxCloudRes.json()) as { doc: { id: string } };

    // 1. When ONLYOFFICE_ENABLED !== 'true', config endpoints must NOT write any recent_documents (including .md or .docx)
    const disabledApp = buildApp(
      {
        DB: memDb.db,
        DATABASE_URL: 'postgres://localhost/test',
        JWT_SIGNING_KEY: JWT_KEY,
        BOT_ENCRYPTION_KEY: 'test-bot-key',
        SERVER_URL: 'https://app.im.codes',
        ONLYOFFICE_ENABLED: 'false',
        ONLYOFFICE_JWT_SECRET: OO_SECRET,
        ONLYOFFICE_PUBLIC_URL: 'https://app.im.codes/onlyoffice',
        ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice:80',
        IMCODES_CLOUD_DOCS_DIR: tmpDir,
        NODE_ENV: 'test',
      },
      { cloudDocStorage: storage },
    );

    for (const url of [
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/repo/README.md')}`,
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/repo/spec.docx')}`,
      `/api/cloud-docs/${mdCloudDoc.id}/onlyoffice/config`,
      `/api/cloud-docs/${docxCloudDoc.id}/onlyoffice/config`,
    ]) {
      const res = await disabledApp.request(url, { headers: bearerHeader('owner-1') });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ enabled: false, fallbackReason: 'onlyoffice_disabled' });
    }

    // Even with openedWithOnlyOffice: true, recording .md while ONLYOFFICE is disabled must be rejected
    const disabledMdRec = await disabledApp.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceKind: 'server_file',
        serverId: 'srv-1',
        filePath: '/repo/README.md',
        title: 'README.md',
        openedWithOnlyOffice: true,
      }),
    });
    expect(disabledMdRec.status).toBe(400);
    expect(await disabledMdRec.json()).toMatchObject({ error: 'onlyoffice_disabled' });

    const disabledMdCloudRec = await disabledApp.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceKind: 'cloud_doc',
        cloudDocId: mdCloudDoc.id,
        openedWithOnlyOffice: true,
      }),
    });
    expect(disabledMdCloudRec.status).toBe(400);
    expect(await disabledMdCloudRec.json()).toMatchObject({ error: 'onlyoffice_disabled' });

    // 2. When ONLYOFFICE_ENABLED === 'true', fetching config alone for .md must NOT record yet (frontend might fall back on api.js failure),
    // and config serves native ONLYOFFICE Markdown (`fileType: 'md'`, `documentType: 'word'`).
    expect(CLOUD_DOC_BLANK_TYPES).toContain('md');
    expect(isConvertTargetType('md')).toBe(true);

    const mdSrvCfg = await app.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/repo/README.md')}`,
      { headers: bearerHeader('owner-1') },
    );
    expect(mdSrvCfg.status).toBe(200);
    expect(await mdSrvCfg.json()).toMatchObject({
      enabled: true,
      config: {
        documentType: 'word',
        document: { fileType: 'md' },
      },
    });

    const mdCloudCfg = await app.request(`/api/cloud-docs/${mdCloudDoc.id}/onlyoffice/config`, {
      headers: bearerHeader('owner-1'),
    });
    expect(mdCloudCfg.status).toBe(200);
    expect(await mdCloudCfg.json()).toMatchObject({
      enabled: true,
      config: {
        documentType: 'word',
        document: { fileType: 'md' },
      },
    });

    // 3. Direct POST /api/recent-documents/record for .md without openedWithOnlyOffice: true must be rejected
    for (const payload of [
      { sourceKind: 'server_file', serverId: 'srv-1', filePath: '/repo/README.md', title: 'README.md' },
      { sourceKind: 'server_file', serverId: 'srv-1', filePath: '/repo/GUIDE.MD', title: 'GUIDE.MD' },
      { sourceKind: 'server_file', serverId: 'srv-1', filePath: '/repo/notes', title: 'notes', mimeType: 'text/markdown; charset=utf-8' },
      { sourceKind: 'cloud_doc', cloudDocId: mdCloudDoc.id },
    ]) {
      const badRec = await app.request('/api/recent-documents/record', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(badRec.status).toBe(400);
      expect(await badRec.json()).toMatchObject({ error: 'markdown_requires_onlyoffice' });
    }

    const emptyRecent = await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') });
    expect(((await emptyRecent.json()) as { items: unknown[] }).items).toHaveLength(0);

    // 4. Verified ONLYOFFICE open of .md (openedWithOnlyOffice: true while ONLYOFFICE_ENABLED === 'true') DOES record
    const okSrvMd = await app.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceKind: 'server_file',
        serverId: 'srv-1',
        filePath: '/repo/README.md',
        title: 'README.md',
        openedWithOnlyOffice: true,
      }),
    });
    expect(okSrvMd.status).toBe(200);

    const okCloudMd = await app.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceKind: 'cloud_doc',
        cloudDocId: mdCloudDoc.id,
        openedWithOnlyOffice: true,
      }),
    });
    expect(okCloudMd.status).toBe(200);

    const populatedRecent = await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') });
    const items = ((await populatedRecent.json()) as { items: Array<{ sourceKind: string; title: string }> }).items;
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.title).sort()).toEqual(['Notes.md', 'README.md']);

    // 5. Post-migration legacy writer boundary (F2): stale pod inserts unverified .md omitting opened_with_onlyoffice
    //    -> read-side listRecentDocumentsRaw / GET /api/recent-documents excludes unverified .md BEFORE LIMIT
    //    so valid verified .md & Office/PDF rows are neither polluted nor crowded out, and users remain isolated.
    const t = Date.now() + 10_000;
    for (let i = 0; i < 5; i += 1) {
      await memDb.db.execute(
        `INSERT INTO recent_documents (
           id, user_id, source_kind, source_key, server_id, server_name, session_name,
           file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14)`,
        [
          `rdoc_legacy_after_${i}`,
          'owner-1',
          'server_file',
          `srv:srv-1:/repo/legacy-${i}.md`,
          'srv-1',
          null,
          null,
          `/repo/legacy-${i}.md`,
          null,
          `legacy-${i}.md`,
          i === 0 ? 'text/markdown; charset=utf-8' : 'text/markdown',
          'view',
          t + 1000 + i,
          t + 1000 + i,
        ],
      );
    }
    // Same source_key for user-bob (unverified .md)
    await memDb.db.execute(
      `INSERT INTO recent_documents (
         id, user_id, source_kind, source_key, server_id, server_name, session_name,
         file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14)`,
      [
        'rdoc_bob_legacy_md',
        'user-bob',
        'server_file',
        'srv:srv-1:/repo/README.md',
        'srv-1',
        null,
        null,
        '/repo/README.md',
        null,
        'README.md',
        'text/markdown',
        'view',
        t + 5000,
        t + 5000,
      ],
    );
    // Valid Office doc older than the 5 polluted legacy .md rows
    await memDb.db.execute(
      `INSERT INTO recent_documents (
         id, user_id, source_kind, source_key, server_id, server_name, session_name,
         file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14)`,
      [
        'rdoc_owner_docx',
        'owner-1',
        'server_file',
        'srv:srv-1:/repo/Spec.docx',
        'srv-1',
        null,
        null,
        '/repo/Spec.docx',
        null,
        'Spec.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'edit',
        t - 5000,
        t - 5000,
      ],
    );

    const limitedRows = await listRecentDocumentsRaw(memDb.db, 'owner-1', 3);
    expect(limitedRows).toHaveLength(3);
    expect(limitedRows.map((r) => r.title).sort()).toEqual(['Notes.md', 'README.md', 'Spec.docx']);

    const limitedRoute = await app.request('/api/recent-documents?limit=3', { headers: bearerHeader('owner-1') });
    expect(limitedRoute.status).toBe(200);
    const limitedJson = (await limitedRoute.json()) as { items: Array<{ title: string }> };
    expect(limitedJson.items.map((i) => i.title).sort()).toEqual(['Notes.md', 'README.md', 'Spec.docx']);

    const bobLimitedRows = await listRecentDocumentsRaw(memDb.db, 'user-bob', 10);
    expect(bobLimitedRows).toHaveLength(0);
  });

  it('rejects internal upload/pasted-text temp paths from Recent recording (POSIX & Windows) while recording created & shared Cloud Docs', async () => {
    const bridge = WsBridge.get('srv-1');
    class MockDaemonWs extends EventEmitter {
      readyState = 1;
      send(raw: string, _opts?: unknown, cb?: () => void) {
        cb?.();
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'fs.read') {
          setTimeout(() => {
            this.emit('message', Buffer.from(JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              path: msg.path,
              content: 'doc-content',
              encoding: 'utf8',
              mtime: Date.now(),
            })), false);
          }, 1);
        }
      }
      close() {}
      ping() {}
    }
    const mockWs = new MockDaemonWs();
    (bridge as unknown as { daemonWs: MockDaemonWs; authenticated: boolean }).daemonWs = mockWs;
    (bridge as unknown as { authenticated: boolean }).authenticated = true;

    const uploadTempPaths = [
      '/home/dev/.imcodes/uploads/237d57beb/pasted-text-2026-11-13T14-12-56-645Z.txt',
      'C:\\Users\\dev\\.imcodes\\uploads\\237d57beb\\pasted-text-2026-11-13T14-12-56-645Z.txt',
      '/home/dev/.imcodes/uploads/abc/spec.docx',
      '~/.imcodes/uploads/abc/report.pdf',
      '/tmp/pasted-text-2026-11-13T14-12-56-645Z.txt',
    ];

    for (const filePath of uploadTempPaths) {
      const recRes = await app.request('/api/recent-documents/record', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'server_file',
          serverId: 'srv-1',
          filePath,
          title: 'temp',
        }),
      });
      expect(recRes.status, `expected 400 rejection for ${filePath}`).toBe(400);

      const ooRes = await app.request(
        `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent(filePath)}`,
        { headers: bearerHeader('owner-1') },
      );
      expect([200, 400]).toContain(ooRes.status);
    }

    // Still zero recent documents for owner-1 after upload-temp opens
    const ownerRecentEmpty = await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') });
    expect(((await ownerRecentEmpty.json()) as { items: unknown[] }).items).toHaveLength(0);

    // Non-upload Office/PDF server file opened via ONLYOFFICE config DOES record
    const validOoRes = await app.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/repo/report.pdf')}`,
      { headers: bearerHeader('owner-1') },
    );
    expect(validOoRes.status).toBe(200);
    const ownerRecentServer = await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') });
    const ownerServerItems = ((await ownerRecentServer.json()) as { items: Array<{ sourceKind: string; filePath?: string | null }> }).items;
    expect(ownerServerItems).toHaveLength(1);
    expect(ownerServerItems[0]).toMatchObject({ sourceKind: 'server_file', filePath: '/repo/report.pdf' });

    // User/agent-created Cloud Doc + shared Cloud Doc open DOES record in recent_documents
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'Agent Spec.docx' }),
    });
    expect(createRes.status).toBe(201);
    const { doc } = (await createRes.json()) as { doc: { id: string } };

    // Share with Bob and open as both owner and shared collaborator
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: doc.id,
        shareMode: 'user',
        targetUserId: 'user-bob',
        role: 'editor',
      }),
    });

    const ownerOpen = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('owner-1'),
    });
    expect(ownerOpen.status).toBe(200);

    const bobOpen = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('user-bob'),
    });
    expect(bobOpen.status).toBe(200);

    const ownerRecent = await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') });
    const ownerItems = ((await ownerRecent.json()) as { items: Array<{ sourceKind: string; cloudDocId?: string | null; title: string }> }).items;
    expect(ownerItems).toHaveLength(2);
    expect(ownerItems.some((it) => it.sourceKind === 'cloud_doc' && it.cloudDocId === doc.id && it.title === 'Agent Spec.docx')).toBe(true);

    const bobRecent = await app.request('/api/recent-documents', { headers: bearerHeader('user-bob') });
    const bobItems = ((await bobRecent.json()) as { items: Array<{ sourceKind: string; cloudDocId?: string | null; title: string }> }).items;
    expect(bobItems).toHaveLength(1);
    expect(bobItems[0]).toMatchObject({ sourceKind: 'cloud_doc', cloudDocId: doc.id, title: 'Agent Spec.docx' });
  });

  it('reuses teams/team_members for sharing, overrides folder grants with doc grants, enforces viewer/allowDownload, and revokes live on callback/member removal/disable', async () => {
    const sqlPath = path.resolve(__dirname, '../src/db/migrations/105_cloud_docs_and_recent_documents.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS cloud_doc_shares');
    expect(sql).toContain('REFERENCES teams(id) ON DELETE CASCADE');
    expect(sql).not.toContain('CREATE TABLE IF NOT EXISTS cloud_doc_teams');

    // Create parent folder -> child folder -> doc1 & doc2
    const f1Res = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Team Workspace' }),
    });
    const { folder: f1 } = (await f1Res.json()) as { folder: { id: string } };

    const d1Res = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'InheritedEdit.docx', folderId: f1.id }),
    });
    const { doc: d1 } = (await d1Res.json()) as { doc: { id: string } };

    const d2Res = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'xlsx', name: 'RestrictedViewer.xlsx', folderId: f1.id }),
    });
    const { doc: d2 } = (await d2Res.json()) as { doc: { id: string } };

    // Bob lists global controlled-node groups (teams)
    const teamsRes = await app.request('/api/cloud-docs/teams', { headers: bearerHeader('user-bob') });
    expect(teamsRes.status).toBe(200);
    const teamsJson = (await teamsRes.json()) as { teams: Array<{ id: string; name: string }> };
    expect(teamsJson.teams.map((t) => t.id)).toEqual(['team-1']);

    // Alice shares parent folder f1 to team-1 as editor + allowDownload=true
    const fShareRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'folder',
        targetId: f1.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        role: 'editor',
        allowDownload: true,
      }),
    });
    expect(fShareRes.status).toBe(201);

    // Alice overrides d2 inside f1 to team-1 as viewer + allowDownload=false
    const d2ShareRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: d2.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        role: 'viewer',
        allowDownload: false,
      }),
    });
    expect(d2ShareRes.status).toBe(201);

    // Bob sees both in sharedDocs, Carol (non-member) sees neither
    const bobList = (await (await app.request('/api/cloud-docs', { headers: bearerHeader('user-bob') })).json()) as {
      sharedFolders: Array<{ id: string; role: string }>;
      sharedDocs: Array<{ id: string; role: string; allowDownload: boolean; sharedVia: string }>;
    };
    expect(bobList.sharedFolders.find((f) => f.id === f1.id)?.role).toBe('editor');
    const bobD1 = bobList.sharedDocs.find((d) => d.id === d1.id);
    const bobD2 = bobList.sharedDocs.find((d) => d.id === d2.id);
    expect(bobD1?.role).toBe('editor');
    expect(bobD1?.allowDownload).toBe(true);
    expect(bobD2?.role).toBe('viewer');
    expect(bobD2?.allowDownload).toBe(false);
    expect(bobD2?.sharedVia).toBe('doc');

    const carolList = (await (await app.request('/api/cloud-docs', { headers: bearerHeader('user-carol') })).json()) as {
      sharedFolders: unknown[];
      sharedDocs: unknown[];
    };
    expect(carolList.sharedFolders).toHaveLength(0);
    expect(carolList.sharedDocs).toHaveLength(0);

    // Viewer write-protection & allowDownload=false enforcement on d2:
    const d2CfgRes = await app.request(`/api/cloud-docs/${d2.id}/onlyoffice/config?mode=edit`, {
      headers: bearerHeader('user-bob'),
    });
    expect(d2CfgRes.status).toBe(200);
    const d2Cfg = (await d2CfgRes.json()) as {
      role: string;
      allowDownload: boolean;
      mode: string;
      token: string;
      config: {
        document: { url: string; key: string; permissions: { edit: boolean; download: boolean; print: boolean; copy: boolean } };
        editorConfig: { callbackUrl: string };
      };
    };
    expect(d2Cfg.role).toBe('viewer');
    expect(d2Cfg.allowDownload).toBe(false);
    expect(d2Cfg.mode).toBe('view'); // ?mode=edit ignored!
    expect(d2Cfg.config.document.permissions.edit).toBe(false);
    expect(d2Cfg.config.document.permissions.download).toBe(false);
    expect(d2Cfg.config.document.permissions.print).toBe(false);

    // /cloud-docs/onlyoffice/file/:token enforces ONLYOFFICE JWT when allowDownload=false & ONLYOFFICE_JWT_SECRET is set
    const d2FilePath = new URL(d2Cfg.config.document.url).pathname;
    expect((await app.request(d2FilePath)).status).toBe(401);
    expect((await app.request(d2FilePath, {
      headers: { Authorization: `Bearer ${d2Cfg.token}` },
    })).status).toBe(401);
    const d2OoJwt = signJwt(
      { url: d2Cfg.config.document.url },
      resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY }),
      300,
    );
    expect((await app.request(d2FilePath, {
      headers: { Authorization: `Bearer ${d2OoJwt}` },
    })).status).toBe(200);

    const d2DlForbidden = await app.request(`/api/cloud-docs/${d2.id}/download`, {
      headers: bearerHeader('user-bob'),
    });
    expect(d2DlForbidden.status).toBe(403);

    const d2PatchForbidden = await app.request(`/api/cloud-docs/${d2.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tamper.xlsx' }),
    });
    expect(d2PatchForbidden.status).toBe(403);

    // Bob opens d1 as editor -> gets ONLYOFFICE config with edit=true + docToken/callbackUrl
    const d1CfgRes = await app.request(`/api/cloud-docs/${d1.id}/onlyoffice/config?mode=edit`, {
      headers: bearerHeader('user-bob'),
    });
    expect(d1CfgRes.status).toBe(200);
    const d1Cfg = (await d1CfgRes.json()) as {
      role: string;
      config: { document: { key: string; url: string }; editorConfig: { callbackUrl: string } };
    };
    expect(d1Cfg.role).toBe('editor');
    const d1CallbackPath = new URL(d1Cfg.config.editorConfig.callbackUrl).pathname;
    const d1FilePath = new URL(d1Cfg.config.document.url).pathname;
    const d1Key = d1Cfg.config.document.key;
    const ooSecret = resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY });
    const d1CallbackJwt = signJwt(
      { status: 2, key: d1Key, url: 'http://onlyoffice:80/cache/bob-edit.docx' },
      ooSecret,
      300,
    );

    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from('bob-collaborative-edit'), { status: 200 })));

    // Pre-check: even if Bob ALREADY received an editor callback token:
    // 1) Downgrade Bob at doc level to viewer -> pre-issued editor callback MUST return 403 and NOT overwrite!
    const downgradeRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: d1.id,
        shareMode: 'user',
        targetUsername: 'bob',
        role: 'viewer',
        allowDownload: true,
      }),
    });
    expect(downgradeRes.status).toBe(201);
    const { share: bobUserShare } = (await downgradeRes.json()) as { share: { id: string } };

    const cbAfterDowngrade = await app.request(d1CallbackPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: d1CallbackJwt }),
    });
    expect(cbAfterDowngrade.status).toBe(403);
    expect(Number(memDb.docs.get(d1.id)?.doc_version)).toBe(1);

    // Revoke user override so Bob is back to folder editor via team-1, then remove Bob from team_members -> live revoke!
    await app.request(`/api/cloud-docs/shares/${bobUserShare.id}`, {
      method: 'DELETE',
      headers: bearerHeader('owner-1'),
    });
    memDb.teamMembers.delete('team-1:user-bob');

    const cbAfterMemberRemoved = await app.request(d1CallbackPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: d1CallbackJwt }),
    });
    expect(cbAfterMemberRemoved.status).toBe(403);

    const fileAfterMemberRemoved = await app.request(d1FilePath);
    expect(fileAfterMemberRemoved.status).toBe(403);

    // Restore membership, then disable Bob's user account (`status = 'disabled'`) -> immediate rejection on callback & file!
    memDb.teamMembers.set('team-1:user-bob', 'member');
    memDb.users.get('user-bob')!.status = 'disabled';

    const cbAfterUserDisabled = await app.request(d1CallbackPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: d1CallbackJwt }),
    });
    expect(cbAfterUserDisabled.status).toBe(403);

    // Re-enable Bob -> now collaborative editor callback succeeds cleanly and bumps doc_version to 2!
    memDb.users.get('user-bob')!.status = 'active';
    const cbValidEditor = await app.request(d1CallbackPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: d1CallbackJwt }),
    });
    expect(cbValidEditor.status).toBe(200);
    expect(Number(memDb.docs.get(d1.id)?.doc_version)).toBe(2);
  });

  it('preserves committed blobs on ambiguous post-commit failures while rolling back proven pre-commit failures (status 2 & 6, blank, upload)', async () => {
    // 1. blank & upload: ambiguous failure leaves committed DB row + blob readable (no 404); pre-commit failure removes blob
    memDb.setFailNextDocInsertMode('ambiguous');
    const ambBlankRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'CommittedDespiteDrop.docx' }),
    });
    expect(ambBlankRes.status).toBe(500);
    const committedDoc = [...memDb.docs.values()].find((d) => d.name === 'CommittedDespiteDrop.docx')!;
    expect(committedDoc).toBeTruthy();
    const dlAmbBlank = await app.request(`/api/cloud-docs/${committedDoc.id}/download`, {
      headers: bearerHeader('owner-1'),
    });
    expect(dlAmbBlank.status).toBe(200);

    memDb.setFailNextDocInsertMode('pre_commit');
    const preUploadForm = new FormData();
    preUploadForm.append('file', new File([Buffer.from('# Should Rollback')], 'Rollback.md', { type: 'text/markdown' }));
    const preUploadRes = await app.request('/api/cloud-docs/files', {
      method: 'POST',
      headers: bearerHeader('owner-1'),
      body: preUploadForm,
    });
    expect(preUploadRes.status).toBe(500);
    expect(fs.readdirSync(path.join(tmpDir, 'owner-1'))).toHaveLength(1);

    memDb.setFailNextDocInsertMode('ambiguous');
    const ambUploadForm = new FormData();
    ambUploadForm.append('file', new File([Buffer.from('# Committed Upload')], 'Kept.md', { type: 'text/markdown' }));
    const ambUploadRes = await app.request('/api/cloud-docs/files', {
      method: 'POST',
      headers: bearerHeader('owner-1'),
      body: ambUploadForm,
    });
    expect(ambUploadRes.status).toBe(500);
    const keptDoc = [...memDb.docs.values()].find((d) => d.name === 'Kept.md')!;
    const dlKept = await app.request(`/api/cloud-docs/${keptDoc.id}/download`, {
      headers: bearerHeader('owner-1'),
    });
    expect(dlKept.status).toBe(200);
    expect(await dlKept.text()).toBe('# Committed Upload');

    // 2. callback status 6 & status 2: ambiguous post-commit failure NEVER deletes live blob
    const cfgRes = await app.request(`/api/cloud-docs/${committedDoc.id}/onlyoffice/config`, {
      headers: bearerHeader('owner-1'),
    });
    const cfg = (await cfgRes.json()) as {
      config: { document: { key: string }; editorConfig: { callbackUrl: string } };
    };
    const callbackUrl = new URL(cfg.config.editorConfig.callbackUrl).pathname;
    const docKey = cfg.config.document.key;
    const ooSecret = resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY });

    // Status 6 with pre_commit error must NOT delete existing v1 file because newStorageKey === current.storage_key
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(Buffer.from('force-save-attempt'), { status: 200 }),
    );
    memDb.setFailNextDocCommitMode('pre_commit');
    const preForceJwt = signJwt({ status: 6, url: 'http://onlyoffice:80/cache/fs1.docx', key: docKey }, ooSecret, 300);
    const preForceRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: preForceJwt }),
    });
    expect(preForceRes.status).toBe(500);
    expect(await storage.exists(committedDoc.storage_key)).toBe(true);

    // Status 6 with ambiguous post-commit error -> SELECT storage_key recovery treats committed write as 200 & preserves blob
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(Buffer.from('force-save-ambiguous'), { status: 200 }),
    );
    memDb.setFailNextDocCommitMode('ambiguous');
    const ambForceJwt = signJwt({ status: 6, url: 'http://onlyoffice:80/cache/fs2.docx', key: docKey }, ooSecret, 300);
    const ambForceRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ambForceJwt }),
    });
    expect(ambForceRes.status).toBe(200);
    const dlAfterForce = await app.request(`/api/cloud-docs/${committedDoc.id}/download`, {
      headers: bearerHeader('owner-1'),
    });
    expect(dlAfterForce.status).toBe(200);
    expect(await dlAfterForce.text()).toBe('force-save-ambiguous');

    // Status 2 with ambiguous post-commit error: DB already moved to v2/storage_key=v2 -> recovery treats as 200 & v2 blob MUST NOT be deleted!
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(Buffer.from('final-v2-committed'), { status: 200 }),
    );
    memDb.setFailNextDocCommitMode('ambiguous');
    const ambFinalJwt = signJwt({ status: 2, url: 'http://onlyoffice:80/cache/final.docx', key: docKey }, ooSecret, 300);
    const ambFinalRes = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ambFinalJwt }),
    });
    expect(ambFinalRes.status).toBe(200);
    expect(Number(memDb.docs.get(committedDoc.id)?.doc_version)).toBe(2);
    const dlAfterAmbFinal = await app.request(`/api/cloud-docs/${committedDoc.id}/download`, {
      headers: bearerHeader('owner-1'),
    });
    expect(dlAfterAmbFinal.status).toBe(200);
    expect(await dlAfterAmbFinal.text()).toBe('final-v2-committed');
  });

  it('mints short-lived download tickets for cookie-less native downloads and enforces live access & allowDownload & token isolation', async () => {
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'NativeDownload.docx' }),
    });
    const { doc } = (await createRes.json()) as { doc: { id: string } };

    // Share with Bob via team-1 (allowDownload = true initially)
    const shareRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: doc.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        role: 'editor',
        allowDownload: true,
      }),
    });
    expect(shareRes.status).toBe(201);
    const { share } = (await shareRes.json()) as { share: { id: string } };

    // 1. Mint ticket with Bearer auth (no Cookie), redeem WITHOUT Authorization or Cookie headers!
    const mintRes = await app.request(`/api/cloud-docs/${doc.id}/download-ticket`, {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ inline: false }),
    });
    expect(mintRes.status).toBe(200);
    const { ticket, downloadPath } = (await mintRes.json()) as { ticket: string; downloadPath: string };
    expect(downloadPath).toBe(`/api/cloud-docs/download/${encodeURIComponent(ticket)}`);

    const redeemNoAuth = await app.request(downloadPath);
    expect(redeemNoAuth.status).toBe(200);
    expect(redeemNoAuth.headers.get('content-disposition')).toContain('attachment');
    expect((await redeemNoAuth.arrayBuffer()).byteLength).toBeGreaterThan(0);

    // 2. Download ticket MUST NOT work as Bearer session token; ONLYOFFICE preview token MUST NOT work on download ticket route
    const ticketAsBearer = await app.request('/api/cloud-docs', {
      headers: { Authorization: `Bearer ${ticket}` },
    });
    expect(ticketAsBearer.status).toBe(401);

    const cfgRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('user-bob'),
    });
    const cfg = (await cfgRes.json()) as { docToken: string };
    const ooAsTicket = await app.request(`/api/cloud-docs/download/${encodeURIComponent(cfg.docToken)}`);
    expect(ooAsTicket.status).toBe(401);

    // 3. Downgrade allowDownload=false AFTER mint -> existing unredeemed ticket MUST fail 403 on redeem, and new mint fails 403!
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: doc.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        role: 'viewer',
        allowDownload: false,
      }),
    });
    expect((await app.request(downloadPath)).status).toBe(403);
    expect(
      (
        await app.request(`/api/cloud-docs/${doc.id}/download-ticket`, {
          method: 'POST',
          headers: bearerHeader('user-bob'),
        })
      ).status,
    ).toBe(403);

    // 4. Re-allow download, mint a new ticket, then remove Bob from team & disable Bob -> redeem MUST fail 403!
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: doc.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        role: 'viewer',
        allowDownload: true,
      }),
    });
    const mintRes2 = await app.request(`/api/cloud-docs/${doc.id}/download-ticket`, {
      method: 'POST',
      headers: bearerHeader('user-bob'),
    });
    const { downloadPath: dp2 } = (await mintRes2.json()) as { downloadPath: string };

    memDb.teamMembers.delete('team-1:user-bob');
    expect((await app.request(dp2)).status).toBe(403);

    memDb.teamMembers.set('team-1:user-bob', 'member');
    memDb.users.get('user-bob')!.status = 'disabled';
    expect((await app.request(dp2)).status).toBe(403);

    // Cleanup revoke check
    await app.request(`/api/cloud-docs/shares/${share.id}`, {
      method: 'DELETE',
      headers: bearerHeader('owner-1'),
    });
  });

  it('aborts oversized streams early without full buffering on callback & upload (exact bounds, spoofed Content-Length, mid-stream error)', { timeout: 20_000 }, async () => {
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'StreamLimit.docx' }),
    });
    const { doc } = (await createRes.json()) as { doc: { id: string } };
    const cfgRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('owner-1'),
    });
    const cfg = (await cfgRes.json()) as {
      config: { document: { key: string }; editorConfig: { callbackUrl: string } };
    };
    const callbackUrl = new URL(cfg.config.editorConfig.callbackUrl).pathname;
    const docKey = cfg.config.document.key;
    const ooSecret = resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY });
    const cbJwt = signJwt({ status: 2, url: 'http://onlyoffice:80/cache/big.docx', key: docKey }, ooSecret, 300);

    // 1. Declared Content-Length > limit aborts before pulling stream chunks
    let declaredCancelled = false;
    let declaredPulls = 0;
    const declaredBigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        declaredPulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        declaredCancelled = true;
      },
    });
    let observedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Response(declaredBigStream, {
        status: 200,
        headers: { 'Content-Length': String(CLOUD_DOCS_MAX_UPLOAD_BYTES + 1) },
      });
    });
    const resDeclared = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cbJwt }),
    });
    expect(resDeclared.status).toBe(413);
    expect(declaredCancelled).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(declaredPulls).toBeLessThanOrEqual(1);

    // 2. Spoofed tiny Content-Length (128 bytes) while streaming 1 MiB chunks past 50 MiB -> cancels & aborts early!
    const chunkSize = 4 * 1024 * 1024;
    const totalChunks = 20; // 80 MiB total if unstopped; cap is 50 MiB (crosses at chunk 13)
    let pulled = 0;
    let cancelledEarly = false;
    const spoofedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > totalChunks) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        cancelledEarly = true;
      },
    });
    let spoofSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      spoofSignal = init?.signal ?? undefined;
      return new Response(spoofedStream, {
        status: 200,
        headers: { 'Content-Length': '128' },
      });
    });
    const resSpoofed = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cbJwt }),
    });
    expect(resSpoofed.status).toBe(413);
    expect(cancelledEarly).toBe(true);
    expect(spoofSignal?.aborted).toBe(true);
    expect(pulled).toBeLessThan(totalChunks);

    // 3. Exact max-1 bytes succeeds; mid-stream error returns 502 and leaves existing content intact
    const midErrStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.error(new Error('socket_reset_mid_transfer'));
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(midErrStream, { status: 200 }));
    const resMidErr = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cbJwt }),
    });
    expect(resMidErr.status).toBe(502);
    expect(Number(memDb.docs.get(doc.id)?.doc_version)).toBe(1);

    // Exact max bytes succeeds (v1 -> v2)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(new Uint8Array(CLOUD_DOCS_MAX_UPLOAD_BYTES), { status: 200 }),
    );
    const resExact = await app.request(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cbJwt }),
    });
    expect(resExact.status).toBe(200);
    expect(Number(memDb.docs.get(doc.id)?.doc_version)).toBe(2);

    // 4. Chunked multipart upload with spoofed tiny Content-Length exceeding ceiling aborts early -> 413 & no DB/blob created
    const docCountBefore = memDb.docs.size;
    let uploadPulled = 0;
    let uploadCancelled = false;
    const hugeUploadStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        uploadPulled += 1;
        if (uploadPulled > 18) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(4 * 1024 * 1024));
      },
      cancel() {
        uploadCancelled = true;
      },
    });
    const reqInit: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: {
        ...bearerHeader('owner-1'),
        'Content-Type': 'multipart/form-data; boundary=----imcodesBoundary',
        'Content-Length': '64',
      },
      body: hugeUploadStream,
      duplex: 'half',
    };
    const hugeUploadRes = await app.request(new Request('http://localhost/api/cloud-docs/files', reqInit));
    expect(hugeUploadRes.status).toBe(413);
    expect(uploadCancelled).toBe(true);
    expect(uploadPulled).toBeLessThan(18);
    expect(memDb.docs.size).toBe(docCountBefore);
  });

  function daemonHeaders(serverId = 'srv-1', secret = 'srv-1-secret', sharedAuthority?: string): Record<string, string> {
    const h: Record<string, string> = {
      [SERVER_ID_HEADER]: serverId,
      Authorization: `Bearer ${secret}`,
    };
    if (sharedAuthority) h[SHARED_MACHINE_AUTHORITY_HEADER] = sharedAuthority;
    return h;
  }

  function mintParticipantAuthority(actorUserId = 'user-bob', serverId = 'srv-1') {
    const now = Date.now();
    memDb.sessionShares.push({
      id: `ss-${actorUserId}-${now}`,
      server_id: serverId,
      session_name: 'main-shared',
      target_user_id: actorUserId,
      role: 'participant',
      created_by: 'owner-1',
      created_at: now - 1000,
      updated_at: now - 1000,
      expires_at: now + 3600_000,
      revoked_at: null,
    });
    return issueSharedMachineAuthority(
      {
        type: SHARED_MACHINE_AUTHORITY_TYPE,
        sub: actorUserId,
        sourceServerId: serverId,
        sessionName: 'main-shared',
        projectName: 'demo-proj',
        shareTarget: { kind: 'main', serverId, sessionName: 'main-shared' },
        actionId: `act-${now}`,
      },
      JWT_KEY,
    );
  }

  it('enforces FULL vs controlled-node gating and fail-closed delegated authority parity', async () => {
    // 1. Owner creates an unshared private doc via FULL daemon token
    const createPrivateRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...daemonHeaders('srv-1', 'srv-1-secret'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'owner-secret', type: 'docx', content: 'Confidential line' }),
    });
    expect(createPrivateRes.status).toBe(201);
    const privateDoc = (await createPrivateRes.json()).doc as { id: string; docVersion: number };

    // 2. Non-FULL (controlled) node daemon token is denied on every cloud-docs endpoint
    const ctrlHeaders = daemonHeaders('srv-ctrl', 'srv-ctrl-secret');
    expect((await app.request('/api/cloud-docs', { headers: ctrlHeaders })).status).toBe(403);
    expect(
      (
        await app.request('/api/cloud-docs/blank', {
          method: 'POST',
          headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'x', type: 'txt' }),
        })
      ).status,
    ).toBe(403);
    expect((await app.request(`/api/cloud-docs/${privateDoc.id}/content`, { headers: ctrlHeaders })).status).toBe(403);
    expect(
      (
        await app.request(`/api/cloud-docs/${privateDoc.id}/content`, {
          method: 'PUT',
          headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'hack', mode: 'replace' }),
        })
      ).status,
    ).toBe(403);
    expect((await app.request(`/api/cloud-docs/${privateDoc.id}`, { method: 'DELETE', headers: ctrlHeaders })).status).toBe(403);

    // 3. Valid participant authority acts strictly as user-bob (cannot see/edit/delete owner's unshared doc)
    const bobAuthority = mintParticipantAuthority('user-bob');
    const bobListRes = await app.request('/api/cloud-docs', {
      headers: daemonHeaders('srv-1', 'srv-1-secret', bobAuthority),
    });
    expect(bobListRes.status).toBe(200);
    const bobList = await bobListRes.json();
    expect(bobList.docs.map((d: { id: string }) => d.id)).not.toContain(privateDoc.id);
    expect(bobList.sharedDocs.map((d: { id: string }) => d.id)).not.toContain(privateDoc.id);

    const bobReadPrivate = await app.request(`/api/cloud-docs/${privateDoc.id}/content`, {
      headers: daemonHeaders('srv-1', 'srv-1-secret', bobAuthority),
    });
    expect(bobReadPrivate.status).toBe(404);

    // 4. Tampered, wrong-server, or revoked delegated authority FAILS CLOSED (never falls back to host owner-1)
    const invalidAuthorities = [
      'not-a-jwt',
      issueSharedMachineAuthority(
        {
          type: SHARED_MACHINE_AUTHORITY_TYPE,
          sub: 'user-bob',
          sourceServerId: 'srv-other',
          sessionName: 'main-shared',
          projectName: 'demo-proj',
          shareTarget: { kind: 'main', serverId: 'srv-other', sessionName: 'main-shared' },
          actionId: 'bad-srv',
        },
        JWT_KEY,
      ),
    ];
    for (const badAuth of invalidAuthorities) {
      const r = await app.request(`/api/cloud-docs/${privateDoc.id}/content`, {
        headers: daemonHeaders('srv-1', 'srv-1-secret', badAuth),
      });
      expect(r.status).toBe(403);
      const rList = await app.request('/api/cloud-docs', {
        headers: daemonHeaders('srv-1', 'srv-1-secret', badAuth),
      });
      expect(rList.status).toBe(403);
    }

    // Revoking the live session share immediately invalidates the already-minted authority
    memDb.sessionShares[0]!.revoked_at = Date.now();
    const afterRevokeRes = await app.request('/api/cloud-docs', {
      headers: daemonHeaders('srv-1', 'srv-1-secret', bobAuthority),
    });
    expect(afterRevokeRes.status).toBe(403);
  });

  it('enforces exact owner / shared editor / shared viewer ACL matrix across folders, docs, content, and shares', async () => {
    const bobAuthority = mintParticipantAuthority('user-bob');
    const bobAgentHeaders = daemonHeaders('srv-1', 'srv-1-secret', bobAuthority);

    // Owner creates shared editor folder + sibling editor folder + viewer doc + owner-only doc
    const f1Res = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SharedWork' }),
    });
    const f1 = (await f1Res.json()).folder as { id: string };
    const f2Res = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SharedArchive' }),
    });
    const f2 = (await f2Res.json()).folder as { id: string };

    // Share f1 & f2 as editor with bob, plus create a doc in f1 and a separate viewer doc shared with carol
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: f1.id, targetUsername: 'bob', role: 'editor', allowDownload: true }),
    });
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: f2.id, targetUsername: 'bob', role: 'editor', allowDownload: true }),
    });

    const viewerDocRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ReadonlyNotice', type: 'md', content: 'View only' }),
    });
    const viewerDoc = (await viewerDocRes.json()).doc as { id: string; docVersion: number };
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'doc', targetId: viewerDoc.id, targetUsername: 'bob', role: 'viewer', allowDownload: true }),
    });

    // Editor (bob agent): CAN create doc + subfolder inside shared editor folder f1
    const bobDocRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CollabSpec', type: 'docx', folderId: f1.id, content: 'Draft 1' }),
    });
    expect(bobDocRes.status).toBe(201);
    const bobDoc = (await bobDocRes.json()).doc as { id: string; docVersion: number };

    const bobSubfolderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Subdir', parentId: f1.id }),
    });
    expect(bobSubfolderRes.status).toBe(201);
    const bobSubfolder = (await bobSubfolderRes.json()).folder as { id: string };

    // Owner sees doc created inside shared folder too (inherited under owner's tree)
    const ownerListRes = await app.request('/api/cloud-docs', { headers: bearerHeader('owner-1') });
    const ownerList = await ownerListRes.json();
    expect(ownerList.docs.some((d: { id: string }) => d.id === bobDoc.id)).toBe(true);

    // Editor CAN edit content, rename, and move within shared editor folders (f1 -> f2)
    const editRes = await app.request(`/api/cloud-docs/${bobDoc.id}/content`, {
      method: 'PUT',
      headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Draft 2', mode: 'append', expectedVersion: 1 }),
    });
    expect(editRes.status).toBe(200);
    expect((await editRes.json()).doc.docVersion).toBe(2);

    const renameMoveRes = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
      method: 'PATCH',
      headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CollabSpecRenamed', folderId: f2.id }),
    });
    expect(renameMoveRes.status).toBe(200);
    expect((await renameMoveRes.json()).doc.folderId).toBe(f2.id);

    // Editor CANNOT move shared doc to root (folderId: null), delete doc/folder, or inspect/manage shares
    expect(
      (
        await app.request(`/api/cloud-docs/${bobDoc.id}`, {
          method: 'PATCH',
          headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ folderId: null }),
        })
      ).status,
    ).toBe(403);
    expect((await app.request(`/api/cloud-docs/${bobDoc.id}`, { method: 'DELETE', headers: bobAgentHeaders })).status).toBe(403);
    expect((await app.request(`/api/cloud-docs/folders/${bobSubfolder.id}`, { method: 'DELETE', headers: bobAgentHeaders })).status).toBe(403);
    expect((await app.request(`/api/cloud-docs/shares/doc/${bobDoc.id}`, { headers: bobAgentHeaders })).status).toBe(403);
    expect(
      (
        await app.request('/api/cloud-docs/shares', {
          method: 'POST',
          headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ shareMode: 'user', targetKind: 'doc', targetId: bobDoc.id, targetUsername: 'carol', role: 'viewer' }),
        })
      ).status,
    ).toBe(403);

    // Viewer (bob on viewerDoc): CAN read/content, CANNOT edit/rename/delete/share
    const viewReadRes = await app.request(`/api/cloud-docs/${viewerDoc.id}/content`, { headers: bobAgentHeaders });
    expect(viewReadRes.status).toBe(200);
    expect((await viewReadRes.json()).content).toBe('View only');

    expect(
      (
        await app.request(`/api/cloud-docs/${viewerDoc.id}/content`, {
          method: 'PUT',
          headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'overwrite', mode: 'replace' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/cloud-docs/${viewerDoc.id}`, {
          method: 'PATCH',
          headers: { ...bobAgentHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'tamper' }),
        })
      ).status,
    ).toBe(403);
    expect((await app.request(`/api/cloud-docs/${viewerDoc.id}`, { method: 'DELETE', headers: bobAgentHeaders })).status).toBe(403);
  });

  it('allows doc owner to move own doc into an active editable shared folder with enterprise guard and preserves non-owner isolation', async () => {
    // owner-1 creates editable & viewer shared folders for user-bob
    const editFolderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'TeamWorkspace' }),
    });
    expect(editFolderRes.status).toBe(201);
    const editFolder = (await editFolderRes.json()).folder as { id: string };

    const viewFolderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ReadOnlyWorkspace' }),
    });
    expect(viewFolderRes.status).toBe(201);
    const viewFolder = (await viewFolderRes.json()).folder as { id: string };

    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: editFolder.id, targetUsername: 'bob', role: 'editor', allowDownload: true }),
    });
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: viewFolder.id, targetUsername: 'bob', role: 'viewer', allowDownload: true }),
    });

    // Bob creates his own doc at Root
    const bobDocRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'BobPersonalNote', type: 'md', content: 'Hello shared team' }),
    });
    expect(bobDocRes.status).toBe(201);
    const bobDoc = (await bobDocRes.json()).doc as { id: string; userId: string };
    expect(bobDoc.userId).toBe('user-bob');

    // Bob CANNOT move his doc into a viewer-only shared folder
    const viewerMoveRes = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: viewFolder.id }),
    });
    expect(viewerMoveRes.status).toBe(403);

    // Enterprise cross-tenant denial fails closed (403) without mutating ownership/folder
    const mockPlugin: EnterpriseServerPlugin = {
      name: 'test-enterprise',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      registerRoutes: () => {},
      authorizeCloudDocShareInTx: async (_tx, ctx) => {
        if (ctx.actorUserId === 'user-bob' && ctx.targetUserId === 'owner-1') {
          return { allowed: false, status: 403, error: 'enterprise_cross_tenant_share_forbidden' };
        }
        return { allowed: true };
      },
    };
    __setLoadedEnterpriseServerPluginForTests(mockPlugin);
    memDb.setAppliedEeMigration(1);
    try {
      const deniedCrossMove = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
        method: 'PATCH',
        headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: editFolder.id }),
      });
      expect(deniedCrossMove.status).toBe(403);
      expect(await deniedCrossMove.json()).toEqual({ error: 'enterprise_cross_tenant_share_forbidden' });
      expect(memDb.docs.get(bobDoc.id)?.user_id).toBe('user-bob');
      expect(memDb.docs.get(bobDoc.id)?.folder_id).toBeNull();
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      memDb.setAppliedEeMigration(0);
    }

    // Bob CAN move his own doc into owner-1's editable shared folder
    const moveRes = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: editFolder.id }),
    });
    expect(moveRes.status).toBe(200);
    const movedDoc = (await moveRes.json()).doc as { id: string; userId: string; folderId: string | null };
    expect(movedDoc.userId).toBe('owner-1');
    expect(movedDoc.folderId).toBe(editFolder.id);

    // Non-owner editor CANNOT steal/move owner-1's doc into a 3rd user's editable shared folder
    const carolFolderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('user-carol'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CarolBox' }),
    });
    const carolFolder = (await carolFolderRes.json()).folder as { id: string };
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('user-carol'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: carolFolder.id, targetUsername: 'bob', role: 'editor', allowDownload: true }),
    });
    const nonOwnerCrossMoveRes = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: carolFolder.id }),
    });
    expect(nonOwnerCrossMoveRes.status).toBe(403);

    // Owner (owner-1) sees it under docs in editFolder, and Bob retains editor access in sharedDocs (cannot move to root)
    const ownerList = await (await app.request('/api/cloud-docs?folderId=*', { headers: bearerHeader('owner-1') })).json();
    expect(ownerList.docs.some((d: { id: string; folderId: string | null }) => d.id === bobDoc.id && d.folderId === editFolder.id)).toBe(true);

    const bobList = await (await app.request('/api/cloud-docs', { headers: bearerHeader('user-bob') })).json();
    expect(bobList.docs.some((d: { id: string }) => d.id === bobDoc.id)).toBe(false);
    expect(bobList.sharedDocs.some((d: { id: string; role: string; folderId: string | null }) => d.id === bobDoc.id && d.role === 'editor' && d.folderId === editFolder.id)).toBe(true);

    const bobToRoot = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: null }),
    });
    expect(bobToRoot.status).toBe(403);
  });

  it('transfers share management exclusively to new owner, validates retained direct shares against target policy, and rolls back atomically on policy denial', async () => {
    // owner-1 creates editable shared folder for user-bob; user-carol has editable folder for owner-1
    const aliceFolderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'AliceTeamFolder' }),
    });
    const aliceFolder = (await aliceFolderRes.json()).folder as { id: string };
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: aliceFolder.id, targetUsername: 'bob', role: 'editor', allowDownload: true }),
    });

    const carolFolderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('user-carol'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CarolSharedSpace' }),
    });
    const carolFolder = (await carolFolderRes.json()).folder as { id: string };
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('user-carol'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'folder', targetId: carolFolder.id, targetUsername: 'alice', role: 'editor', allowDownload: true }),
    });

    // Bob creates a doc and shares it directly with Carol (viewer) and Alice (editor)
    const bobDocRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HandoverDoc', type: 'md', content: 'Handover body' }),
    });
    const bobDoc = (await bobDocRes.json()).doc as { id: string };

    const shareCarolRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'doc', targetId: bobDoc.id, targetUsername: 'carol', role: 'viewer', allowDownload: true }),
    });
    const shareCarol = (await shareCarolRes.json()).share as { id: string };
    const shareAliceRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'user', targetKind: 'doc', targetId: bobDoc.id, targetUsername: 'alice', role: 'editor', allowDownload: true }),
    });
    const shareAlice = (await shareAliceRes.json()).share as { id: string };

    // 1. Enterprise policy permits Bob->Alice transfer but forbids Alice->Carol direct share retention -> must roll back atomically!
    const policyMock: EnterpriseServerPlugin = {
      name: 'test-enterprise',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      registerRoutes: () => {},
      authorizeCloudDocShareInTx: async (_tx, ctx) => {
        if (ctx.actorUserId === 'owner-1' && ctx.targetUserId === 'user-carol') {
          return { allowed: false, status: 403, error: 'enterprise_cross_tenant_share_forbidden' };
        }
        return { allowed: true };
      },
    };
    __setLoadedEnterpriseServerPluginForTests(policyMock);
    memDb.setAppliedEeMigration(1);
    try {
      const rejectedTransfer = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
        method: 'PATCH',
        headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: aliceFolder.id }),
      });
      expect(rejectedTransfer.status).toBe(403);
      expect(await rejectedTransfer.json()).toEqual({ error: 'enterprise_cross_tenant_share_forbidden' });
      expect(memDb.docs.get(bobDoc.id)?.user_id).toBe('user-bob');
      expect(memDb.docs.get(bobDoc.id)?.folder_id).toBeNull();
      expect(memDb.shares.get(shareCarol.id)?.revoked_at).toBeNull();
      expect(memDb.shares.get(shareAlice.id)?.revoked_at).toBeNull();
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      memDb.setAppliedEeMigration(0);
    }

    // 2. Team-share eligibility check: owner-1 creates a doc shared with team-1 (Carol is NOT in team-1) -> transfer to Carol's folder is rejected (403)
    const teamDocRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'TeamDoc', type: 'md', content: 'Ops only' }),
    });
    const teamDoc = (await teamDocRes.json()).doc as { id: string };
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareMode: 'team', targetKind: 'doc', targetId: teamDoc.id, targetTeamId: 'team-1', role: 'viewer', allowDownload: true }),
    });
    const ineligibleTeamTransfer = await app.request(`/api/cloud-docs/${teamDoc.id}`, {
      method: 'PATCH',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: carolFolder.id }),
    });
    expect(ineligibleTeamTransfer.status).toBe(403);
    expect(memDb.docs.get(teamDoc.id)?.user_id).toBe('owner-1');

    // 3. Successful transfer from Bob to Alice's editable folder:
    // - Self-share to Alice is cleanly revoked; shareCarol keeps historical created_by='user-bob'
    // - Former owner/creator Bob CANNOT list/update/revoke shareCarol (403)
    // - New owner Alice CAN list, update, and revoke shareCarol (200), removing Carol's access
    const revokeHookCalls: string[] = [];
    __setLoadedEnterpriseServerPluginForTests({
      name: 'test-enterprise',
      schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
      registerRoutes: () => {},
      onCloudDocShareChangedInTx: async (_tx, change) => {
        revokeHookCalls.push(`${change.changeKind}:${change.shareId}`);
      },
    });
    memDb.setAppliedEeMigration(1);
    try {
      const okTransfer = await app.request(`/api/cloud-docs/${bobDoc.id}`, {
        method: 'PATCH',
        headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: aliceFolder.id }),
      });
      expect(okTransfer.status).toBe(200);
      expect((await okTransfer.json()).doc.userId).toBe('owner-1');
      expect(memDb.shares.get(shareAlice.id)?.revoked_at).not.toBeNull();
      expect(memDb.shares.get(shareCarol.id)?.revoked_at).toBeNull();
      expect(memDb.shares.get(shareCarol.id)?.created_by).toBe('user-bob');
      expect(revokeHookCalls).toContain(`revoke:${shareAlice.id}`);

      // Former owner/creator Bob (now only folder editor) is forbidden from managing shares on bobDoc
      expect((await app.request(`/api/cloud-docs/shares/doc/${bobDoc.id}`, { headers: bearerHeader('user-bob') })).status).toBe(403);
      expect(
        (
          await app.request(`/api/cloud-docs/shares/${shareCarol.id}`, {
            method: 'DELETE',
            headers: bearerHeader('user-bob'),
          })
        ).status,
      ).toBe(403);

      // New owner Alice lists, updates, and revokes Carol's retained share cleanly (despite created_by='user-bob')
      const aliceSharesRes = await app.request(`/api/cloud-docs/shares/doc/${bobDoc.id}`, {
        headers: bearerHeader('owner-1'),
      });
      expect(aliceSharesRes.status).toBe(200);
      const aliceShares = (await aliceSharesRes.json()).shares as Array<{ id: string }>;
      expect(aliceShares.map((s) => s.id)).toEqual([shareCarol.id]);

      const aliceUpdateRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareMode: 'user', targetKind: 'doc', targetId: bobDoc.id, targetUsername: 'carol', role: 'editor', allowDownload: true }),
      });
      expect(aliceUpdateRes.status).toBe(201);

      const aliceRevokeRes = await app.request(`/api/cloud-docs/shares/${shareCarol.id}`, {
        method: 'DELETE',
        headers: bearerHeader('owner-1'),
      });
      expect(aliceRevokeRes.status).toBe(200);
      expect(memDb.shares.get(shareCarol.id)?.revoked_at).not.toBeNull();
      expect(revokeHookCalls).toContain(`revoke:${shareCarol.id}`);
      expect((await app.request(`/api/cloud-docs/${bobDoc.id}/content`, { headers: bearerHeader('user-carol') })).status).toBe(404);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      memDb.setAppliedEeMigration(0);
    }
  });

  it('supports OOXML & text content read/write, optimistic CAS, unsupported format error, and storage/DB rollback', async () => {
    const ownerDaemon = daemonHeaders('srv-1', 'srv-1-secret');

    // Create docx, xlsx, pptx, txt with initial content and verify round-trips
    const xlsxRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Budget', type: 'xlsx', content: 'Item\tCost\nHost\t42' }),
    });
    expect(xlsxRes.status).toBe(201);
    const xlsxDoc = (await xlsxRes.json()).doc as { id: string; docVersion: number };

    const xlsxRead = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, { headers: ownerDaemon });
    expect(xlsxRead.status).toBe(200);
    const xlsxBody = await xlsxRead.json();
    expect(xlsxBody.format).toBe('xlsx');
    expect(xlsxBody.sheets).toEqual([{ name: 'Sheet1', rows: [['Item', 'Cost'], ['Host', '42']] }]);

    // Append row + verify version 1 -> 2
    const appendRes = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Domain\t15', mode: 'append', expectedVersion: 1 }),
    });
    expect(appendRes.status).toBe(200);
    const afterAppend = await appendRes.json();
    expect(afterAppend.doc.docVersion).toBe(2);

    // Stale expectedVersion -> 409 conflict & version stays 2
    const conflictRes = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'stale', mode: 'replace', expectedVersion: 1 }),
    });
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()).error).toBe('version_conflict');
    expect(Number(memDb.docs.get(xlsxDoc.id)?.doc_version)).toBe(2);

    // Pre-commit DB failure rolls back orphan blob and leaves v2 intact
    const filesBefore = fs.readdirSync(tmpDir, { recursive: true }).length;
    memDb.setFailNextDocCommitMode('pre_commit');
    const failedWriteRes = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'should-rollback', mode: 'replace', expectedVersion: 2 }),
    });
    expect(failedWriteRes.status).toBe(500);
    expect(Number(memDb.docs.get(xlsxDoc.id)?.doc_version)).toBe(2);
    expect(fs.readdirSync(tmpDir, { recursive: true }).length).toBe(filesBefore);
    const verifyIntact = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, { headers: ownerDaemon });
    expect((await verifyIntact.json()).content).toContain('Domain\t15');

    // Unsupported format (.pdf) returns 400 unsupported_document_type on read & unsupported_content_edit on write
    const form = new FormData();
    form.set('file', new File([Buffer.from('%PDF-1.4\n')], 'manual.pdf', { type: 'application/pdf' }));
    const pdfRes = await app.request('/api/cloud-docs/files', {
      method: 'POST',
      headers: ownerDaemon,
      body: form,
    });
    const pdfDoc = (await pdfRes.json()).doc as { id: string };
    const readPdfRes = await app.request(`/api/cloud-docs/${pdfDoc.id}/content`, { headers: ownerDaemon });
    expect(readPdfRes.status).toBe(400);
    expect((await readPdfRes.json()).error).toBe('unsupported_document_type');
    const writePdfRes = await app.request(`/api/cloud-docs/${pdfDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'x', mode: 'replace' }),
    });
    expect(writePdfRes.status).toBe(400);
    expect((await writePdfRes.json()).error).toBe('unsupported_content_edit');

    // F1 causal test: DB rows returning string doc_version (e.g. pg driver numeric/bigint coercion)
    // normalize cleanly without string concatenation ('1' + 1 -> '11') or false 409 conflicts.
    const rawRow = memDb.docs.get(xlsxDoc.id)!;
    (rawRow as unknown as { doc_version: string | number }).doc_version = '2';
    const staleWithStringRow = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'conflict', mode: 'replace', expectedVersion: 1 }),
    });
    expect(staleWithStringRow.status).toBe(409);
    expect(await staleWithStringRow.json()).toEqual({ error: 'version_conflict', currentVersion: 2 });

    const validWithStringRow = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'UpdatedRow\t99', mode: 'replace', expectedVersion: 2 }),
    });
    expect(validWithStringRow.status).toBe(200);
    expect((await validWithStringRow.json()).doc.docVersion).toBe(3);

    // F4 causal test: combined PUT /content + metadata rejects atomically when metadata/ACL fails
    const folderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'TargetFolder' }),
    });
    const targetFolderId = (await folderRes.json()).folder.id as string;
    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetKind: 'doc', targetId: xlsxDoc.id, granteeType: 'user', granteeId: 'u-alice', role: 'editor' }),
    });
    const aliceShared = {
      ...ownerDaemon,
      [SHARED_MACHINE_AUTHORITY_HEADER]: mintParticipantAuthority('u-alice'),
    };

    // Participant editor attempts combined content append + move to root (folderId: null, forbidden to non-owner)
    const filesCountBeforeReject = fs.readdirSync(tmpDir, { recursive: true }).length;
    const forbiddenCombo = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...aliceShared, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'SHOULD_NOT_WRITE',
        mode: 'append',
        name: 'HijackedName',
        folderId: null,
        expectedVersion: 3,
      }),
    });
    expect(forbiddenCombo.status).toBe(403);
    expect(Number(memDb.docs.get(xlsxDoc.id)?.doc_version)).toBe(3);
    expect(memDb.docs.get(xlsxDoc.id)?.name).toBe('Budget.xlsx');
    expect(fs.readdirSync(tmpDir, { recursive: true }).length).toBe(filesCountBeforeReject);
    const readAfterReject = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, { headers: ownerDaemon });
    expect((await readAfterReject.json()).content).not.toContain('SHOULD_NOT_WRITE');

    // Owner combined edit updates content + name + folderId atomically with one version bump
    const okCombo = await app.request(`/api/cloud-docs/${xlsxDoc.id}/content`, {
      method: 'PUT',
      headers: { ...ownerDaemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'CombinedRow\t55',
        mode: 'append',
        name: 'BudgetFinal',
        folderId: targetFolderId,
        expectedVersion: 3,
      }),
    });
    expect(okCombo.status).toBe(200);
    expect((await okCombo.json()).doc).toMatchObject({
      docVersion: 4,
      name: 'BudgetFinal.xlsx',
      folderId: targetFolderId,
    });
  });

  it('builds and signs desktop, mobile view, and mobile edit Cloud Doc ONLYOFFICE configs consistently via ?mobile=1 / ?mobile=true', async () => {
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'xlsx', name: 'MobileSheet.xlsx' }),
    });
    expect(createRes.status).toBe(201);
    const { doc } = (await createRes.json()) as { doc: { id: string } };
    const ooSecret = resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY });

    // 1. Desktop default
    const desktopRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config?mode=edit`, {
      headers: bearerHeader('owner-1'),
    });
    expect(desktopRes.status).toBe(200);
    const desktopBody = (await desktopRes.json()) as {
      config: { type?: string; editorConfig: { mode: string; customization: Record<string, unknown> }; token: string };
    };
    expect(desktopBody.config.type).toBeUndefined();
    expect(desktopBody.config.editorConfig.customization).toEqual({
      forcesave: true,
      compactHeader: true,
    });
    const desktopClaims = verifyJwt(desktopBody.config.token, ooSecret) as Record<string, unknown>;
    expect(desktopClaims.type).toBeUndefined();

    // 2. Mobile + view (spreadsheet omits fit-to-width zoom; uses embedded shell to strip ONLYOFFICE CE desktop ribbon/sidebars)
    const mobileViewRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config?mode=view&mobile=1`, {
      headers: bearerHeader('owner-1'),
    });
    expect(mobileViewRes.status).toBe(200);
    const mobileViewBody = (await mobileViewRes.json()) as {
      config: { type?: string; editorConfig: { mode: string; customization: Record<string, unknown> }; token: string };
    };
    expect(mobileViewBody.config.type).toBe('embedded');
    expect(mobileViewBody.config.editorConfig.mode).toBe('view');
    expect(mobileViewBody.config.editorConfig.customization).toEqual({
      forcesave: true,
      compactHeader: true,
      compactToolbar: true,
      toolbarNoTabs: true,
      hideRightMenu: true,
      hideRulers: true,
      layout: {
        leftMenu: false,
        rightMenu: false,
      },
      help: false,
      feedback: false,
      chat: false,
      toolbarHideFileName: true,
    });
    const mobileViewClaims = verifyJwt(mobileViewBody.config.token, ooSecret) as Record<string, unknown>;
    expect(mobileViewClaims.type).toBe('embedded');
    expect((mobileViewClaims.editorConfig as { customization: Record<string, unknown> }).customization).toEqual(
      mobileViewBody.config.editorConfig.customization,
    );

    // 3. Mobile + edit (spreadsheet keeps desktop type for CE editing compatibility and omits page-width zoom)
    const mobileEditRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config?mode=edit&mobile=true`, {
      headers: bearerHeader('owner-1'),
    });
    expect(mobileEditRes.status).toBe(200);
    const mobileEditBody = (await mobileEditRes.json()) as {
      config: { type?: string; editorConfig: { mode: string; customization: Record<string, unknown> }; token: string };
    };
    expect(mobileEditBody.config.type).toBe('desktop');
    expect(mobileEditBody.config.editorConfig.mode).toBe('edit');
    expect(mobileEditBody.config.editorConfig.customization).toEqual({
      forcesave: true,
      compactHeader: true,
      compactToolbar: true,
      toolbarNoTabs: true,
      hideRightMenu: true,
      hideRulers: true,
      layout: {
        leftMenu: false,
        rightMenu: false,
      },
      help: false,
      feedback: false,
      chat: false,
      toolbarHideFileName: true,
    });
    const mobileEditClaims = verifyJwt(mobileEditBody.config.token, ooSecret) as Record<string, unknown>;
    expect(mobileEditClaims.type).toBe('desktop');
    expect((mobileEditClaims.editorConfig as { customization: Record<string, unknown> }).customization).toEqual(
      mobileEditBody.config.editorConfig.customization,
    );

    // 3b. Mobile + DOCX (page-based document gets fit-to-width zoom: -2 in both embedded view and desktop edit)
    const docxCreateRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'MobileDoc.docx' }),
    });
    expect(docxCreateRes.status).toBe(201);
    const { doc: docxDoc } = (await docxCreateRes.json()) as { doc: { id: string } };
    const mobileDocxViewRes = await app.request(`/api/cloud-docs/${docxDoc.id}/onlyoffice/config?mode=view&mobile=1`, {
      headers: bearerHeader('owner-1'),
    });
    expect(mobileDocxViewRes.status).toBe(200);
    const mobileDocxViewBody = (await mobileDocxViewRes.json()) as {
      config: { type?: string; editorConfig: { mode: string; customization: Record<string, unknown> }; token: string };
    };
    expect(mobileDocxViewBody.config.type).toBe('embedded');
    expect(mobileDocxViewBody.config.editorConfig.customization.zoom).toBe(-2);
    const mobileDocxViewClaims = verifyJwt(mobileDocxViewBody.config.token, ooSecret) as Record<string, unknown>;
    expect((mobileDocxViewClaims.editorConfig as { customization: Record<string, unknown> }).customization.zoom).toBe(-2);

    // 4. Mobile + PDF (case-insensitive via shared helper & real route): omits toolbarNoTabs to avoid CE 10.0 index_loader.html 404
    const pdfForm = new FormData();
    pdfForm.set('file', new File([Buffer.from('%PDF-1.4\n')], 'MobileReport.PDF', { type: 'application/pdf' }));
    const pdfUploadRes = await app.request('/api/cloud-docs/files', {
      method: 'POST',
      headers: bearerHeader('owner-1'),
      body: pdfForm,
    });
    expect(pdfUploadRes.status).toBe(201);
    const { doc: pdfDoc } = (await pdfUploadRes.json()) as { doc: { id: string } };
    const mobilePdfRes = await app.request(`/api/cloud-docs/${pdfDoc.id}/onlyoffice/config?mode=view&mobile=1`, {
      headers: bearerHeader('owner-1'),
    });
    expect(mobilePdfRes.status).toBe(200);
    const mobilePdfBody = (await mobilePdfRes.json()) as {
      config: { type?: string; editorConfig: { mode: string; customization: Record<string, unknown> }; token: string };
    };
    const expectedMobilePdfCustomization = {
      forcesave: true,
      compactHeader: true,
      compactToolbar: true,
      zoom: -2,
      hideRightMenu: true,
      hideRulers: true,
      layout: {
        leftMenu: false,
        rightMenu: false,
      },
      help: false,
      feedback: false,
      chat: false,
      toolbarHideFileName: true,
    };
    expect(mobilePdfBody.config.type).toBe('embedded');
    expect(mobilePdfBody.config.editorConfig.mode).toBe('view');
    expect(mobilePdfBody.config.editorConfig.customization).toEqual(expectedMobilePdfCustomization);
    expect('toolbarNoTabs' in mobilePdfBody.config.editorConfig.customization).toBe(false);
    const mobilePdfClaims = verifyJwt(mobilePdfBody.config.token, ooSecret) as Record<string, unknown>;
    expect(mobilePdfClaims.type).toBe('embedded');
    expect((mobilePdfClaims.editorConfig as { customization: Record<string, unknown> }).customization).toEqual(
      expectedMobilePdfCustomization,
    );
    expect(
      'toolbarNoTabs' in (mobilePdfClaims.editorConfig as { customization: Record<string, unknown> }).customization,
    ).toBe(false);
  });

  it('returns isOwner, ownerName, and sharedTeamName in GET /api/recent-documents without leaking on denied items', async () => {
    const ownedRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'Owned.docx' }),
    });
    const { doc: ownedDoc } = (await ownedRes.json()) as { doc: { id: string } };

    const directRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'xlsx', name: 'DirectShared.xlsx' }),
    });
    const { doc: directDoc } = (await directRes.json()) as { doc: { id: string } };

    const folderRes = await app.request('/api/cloud-docs/folders', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Group Folder' }),
    });
    const { folder } = (await folderRes.json()) as { folder: { id: string } };

    const teamRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'xlsx', name: 'TeamShared.xlsx', folderId: folder.id }),
    });
    const { doc: teamDoc } = (await teamRes.json()) as { doc: { id: string } };

    const directShareRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: directDoc.id,
        shareMode: 'user',
        targetUserId: 'user-bob',
        role: 'editor',
      }),
    });
    expect(directShareRes.status).toBe(201);
    const { share: directShare } = (await directShareRes.json()) as { share: { id: string } };

    const teamShareRes = await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'folder',
        targetId: folder.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        role: 'viewer',
      }),
    });
    expect(teamShareRes.status).toBe(201);

    // Record Cloud Docs in Recent
    expect((await app.request(`/api/cloud-docs/${ownedDoc.id}/onlyoffice/config`, { headers: bearerHeader('owner-1') })).status).toBe(200);
    expect((await app.request(`/api/cloud-docs/${directDoc.id}/onlyoffice/config`, { headers: bearerHeader('user-bob') })).status).toBe(200);
    expect((await app.request(`/api/cloud-docs/${teamDoc.id}/onlyoffice/config`, { headers: bearerHeader('user-bob') })).status).toBe(200);

    // Add team-shared server_file grant and record server_file recents for owner-1 and user-bob
    memDb.documentShares.push({
      id: 'ds-team-1',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/repo/TeamSheet.xlsx',
      share_mode: 'team',
      target_user_id: 'team:team-1',
      role: 'editor',
      allow_download: true,
      participant_label: null,
      expires_at: null,
      revoked_at: null,
      redeemed_by_user_id: null,
      updated_at: Date.now(),
    });
    expect((await app.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceKind: 'server_file', serverId: 'srv-1', filePath: '/repo/TeamSheet.xlsx', title: 'TeamSheet.xlsx' }),
    })).status).toBe(200);
    expect((await app.request('/api/recent-documents/record', {
      method: 'POST',
      headers: { ...bearerHeader('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceKind: 'server_file', serverId: 'srv-1', filePath: '/repo/TeamSheet.xlsx', title: 'TeamSheet.xlsx' }),
    })).status).toBe(200);

    type RecentResp = {
      items: Array<{
        sourceKind: string;
        cloudDocId?: string | null;
        title: string;
        accessible: boolean;
        role?: string;
        isOwner?: boolean;
        ownerName?: string | null;
        sharedTeamName?: string | null;
      }>;
    };

    const ownerRecent = (await (await app.request('/api/recent-documents', { headers: bearerHeader('owner-1') })).json()) as RecentResp;
    const ownerCloud = ownerRecent.items.find((i) => i.cloudDocId === ownedDoc.id);
    const ownerSrv = ownerRecent.items.find((i) => i.sourceKind === 'server_file');
    expect(ownerCloud).toMatchObject({
      accessible: true,
      isOwner: true,
      ownerName: 'Alice',
      sharedTeamName: null,
      role: 'editor',
    });
    expect(ownerSrv).toMatchObject({
      accessible: true,
      isOwner: true,
      ownerName: 'Alice',
      sharedTeamName: null,
      role: 'editor',
    });

    const bobRecent = (await (await app.request('/api/recent-documents', { headers: bearerHeader('user-bob') })).json()) as RecentResp;
    const bobDirect = bobRecent.items.find((i) => i.cloudDocId === directDoc.id);
    const bobTeam = bobRecent.items.find((i) => i.cloudDocId === teamDoc.id);
    const bobSrv = bobRecent.items.find((i) => i.sourceKind === 'server_file');
    expect(bobDirect).toMatchObject({
      accessible: true,
      isOwner: false,
      ownerName: 'Alice',
      sharedTeamName: null,
      role: 'editor',
    });
    expect(bobTeam).toMatchObject({
      accessible: true,
      isOwner: false,
      ownerName: 'Alice',
      sharedTeamName: 'Ops Group',
      role: 'viewer',
    });
    expect(bobSrv).toMatchObject({
      accessible: true,
      isOwner: false,
      ownerName: 'Alice',
      sharedTeamName: 'Ops Group',
      role: 'editor',
    });

    // Revoking share + removing Bob from team strips ownerName/sharedTeamName/isOwner on denied items
    expect((await app.request(`/api/cloud-docs/shares/${directShare.id}`, {
      method: 'DELETE',
      headers: bearerHeader('owner-1'),
    })).status).toBe(200);
    memDb.teamMembers.delete('team-1:user-bob');

    const bobDenied = (await (await app.request('/api/recent-documents', { headers: bearerHeader('user-bob') })).json()) as RecentResp;
    for (const item of bobDenied.items) {
      expect(item.accessible).toBe(false);
      expect(item.isOwner).toBeUndefined();
      expect(item.ownerName).toBeUndefined();
      expect(item.sharedTeamName).toBeUndefined();
    }
  });

  it('P0-3: enforces strict URL, token, and optional operation=download binding on /cloud-docs/onlyoffice/file/:token', async () => {
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: 'StrictBind.docx', content: 'Secret payload' }),
    });
    expect(createRes.status).toBe(201);
    const { doc } = (await createRes.json()) as { doc: { id: string } };

    await app.request('/api/cloud-docs/shares', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'doc',
        targetId: doc.id,
        shareMode: 'user',
        targetUserId: 'user-bob',
        role: 'viewer',
        allowDownload: false,
      }),
    });

    const cfgRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('user-bob'),
    });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { config: { document: { url: string } } };
    const docUrl = cfg.config.document.url;
    const docPath = new URL(docUrl).pathname;
    const ooSecret = resolveOnlyOfficeJwtSecret({ ONLYOFFICE_JWT_SECRET: OO_SECRET, JWT_SIGNING_KEY: JWT_KEY });

    const okDownloadOpJwt = signJwt({ url: docUrl, operation: 'download' }, ooSecret, 300);
    expect(
      (await app.request(docPath, { headers: { Authorization: `Bearer ${okDownloadOpJwt}` } })).status,
    ).toBe(200);

    const okOfficialEnvelopeJwt = signJwt({ payload: { url: docUrl }, operation: 'download' }, ooSecret, 300);
    expect(
      (await app.request(docPath, { headers: { Authorization: `Bearer ${okOfficialEnvelopeJwt}` } })).status,
    ).toBe(200);

    const okLegacyEnvelopeJwt = signJwt({ payload: { url: docUrl } }, ooSecret, 300);
    expect(
      (await app.request(docPath, { headers: { Authorization: `Bearer ${okLegacyEnvelopeJwt}` } })).status,
    ).toBe(200);

    for (const badPayload of [
      { url: docUrl, operation: 'converter' },
      { payload: { url: docUrl }, operation: 'converter' },
      { operation: 'download', payload: { url: docUrl, operation: 'converter' } },
      { operation: 'converter', payload: { url: docUrl, operation: 'download' } },
      { payload: { url: docUrl }, operation: '' },
      { operation: 'download' },
      { url: 'http://localhost:19138/api/cloud-docs/onlyoffice/file/wrong-token-value' },
      { url: `https://untrusted.invalid${docPath}` },
    ]) {
      const badJwt = signJwt(badPayload, ooSecret, 300);
      const res = await app.request(docPath, { headers: { Authorization: `Bearer ${badJwt}` } });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'invalid_onlyoffice_jwt' });
    }
  });

  it('emits RFC 6266 + RFC 5987 Content-Disposition for Chinese filenames on download, ticket, and ONLYOFFICE file routes', async () => {
    const chineseName = '2026年 财务报告(终版).docx';
    const createRes = await app.request('/api/cloud-docs/blank', {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'docx', name: chineseName }),
    });
    expect(createRes.status).toBe(201);
    const { doc } = (await createRes.json()) as { doc: { id: string } };

    const assertRfc5987Disposition = (header: string | null, expectedDisposition: 'attachment' | 'inline') => {
      expect(header).toBeTruthy();
      expect(header!.startsWith(`${expectedDisposition}; `)).toBe(true);
      expect(header).not.toMatch(/filename="[^"]*%[0-9A-F]{2}/i);
      const star = /filename\*=UTF-8''([^;]+)$/.exec(header!);
      expect(star?.[1]).toBeTruthy();
      expect(star![1]).not.toMatch(/['()*]/);
      expect(decodeURIComponent(star![1])).toBe(chineseName);
    };

    // 1. Direct download (?download=1)
    const directRes = await app.request(`/api/cloud-docs/${doc.id}/download?download=1`, {
      headers: bearerHeader('owner-1'),
    });
    expect(directRes.status).toBe(200);
    assertRfc5987Disposition(directRes.headers.get('content-disposition'), 'attachment');

    // 2. Native download-ticket route (/api/cloud-docs/download/:ticket)
    const mintRes = await app.request(`/api/cloud-docs/${doc.id}/download-ticket`, {
      method: 'POST',
      headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ inline: false }),
    });
    expect(mintRes.status).toBe(200);
    const { downloadPath } = (await mintRes.json()) as { downloadPath: string };
    const ticketRes = await app.request(downloadPath);
    expect(ticketRes.status).toBe(200);
    assertRfc5987Disposition(ticketRes.headers.get('content-disposition'), 'attachment');

    // 3. ONLYOFFICE cloud-doc file route (/api/cloud-docs/onlyoffice/file/:token)
    const cfgRes = await app.request(`/api/cloud-docs/${doc.id}/onlyoffice/config`, {
      headers: bearerHeader('owner-1'),
    });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { config: { document: { url: string } } };
    const ooFileRes = await app.request(new URL(cfg.config.document.url).pathname);
    expect(ooFileRes.status).toBe(200);
    assertRfc5987Disposition(ooFileRes.headers.get('content-disposition'), 'inline');
  });

  describe('Enterprise Cloud Doc Share Seam & Schema Guard', () => {
    it('succeeds in standalone public mode (plugin === null) with 201 and commits exactly once in tx', async () => {
      __setLoadedEnterpriseServerPluginForTests(null);
      memDb.setAppliedEeMigration(0);

      const createRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'StandaloneShare.docx' }),
      });
      expect(createRes.status).toBe(201);
      const { doc } = (await createRes.json()) as { doc: { id: string } };

      memDb.clearTransactionTraces();

      const shareRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
        }),
      });
      expect(shareRes.status).toBe(201);
      const { share } = (await shareRes.json()) as { share: { id: string; targetUserId?: string } };
      expect(share.targetUserId).toBe('user-bob');
      expect(memDb.shares.has(share.id)).toBe(true);
      expect(memDb.shares.get(share.id)?.target_user_id).toBe('user-bob');

      // Verify transaction boundary & commit
      expect(memDb.getTransactionTraces().length).toBe(1);
      const trace = memDb.getLastTransactionTrace();
      expect(trace).toBeTruthy();
      expect(trace!.committed).toBe(true);
      expect(trace!.rolledBack).toBe(false);
      expect(trace!.tx).not.toBe(memDb.db);

      // Verify schema guard, doc lock/ownership check, user target resolution, and share insertion all used tx
      const normSql = (s: string) => s.replace(/\s+/g, ' ').trim();
      expect(trace!.queries.some((q) => normSql(q.sql).includes('pg_advisory_xact_lock'))).toBe(true);
      expect(trace!.queries.some((q) => normSql(q.sql).includes('FROM cloud_docs WHERE id = $1 FOR UPDATE'))).toBe(true);
      expect(trace!.queries.some((q) => normSql(q.sql).includes('SELECT id, status FROM users WHERE id = $1'))).toBe(true);
      expect(trace!.queries.some((q) => normSql(q.sql).includes('FROM cloud_doc_shares'))).toBe(true);
      expect(trace!.executes.some((e) => normSql(e.sql).includes('INSERT INTO cloud_doc_shares'))).toBe(true);
    });

    it('returns 503 enterprise_plugin_required when ee migration exists but plugin is null, triggering rollback', async () => {
      __setLoadedEnterpriseServerPluginForTests(null);
      memDb.setAppliedEeMigration(1);

      const createRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'EeGuardTest.docx' }),
      });
      expect(createRes.status).toBe(201);
      const { doc } = (await createRes.json()) as { doc: { id: string } };

      const sharesBefore = memDb.shares.size;
      memDb.clearTransactionTraces();

      const shareRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
        }),
      });
      expect(shareRes.status).toBe(503);
      expect(await shareRes.json()).toEqual({ error: 'enterprise_plugin_required' });
      expect(memDb.shares.size).toBe(sharesBefore);

      // Verify transaction boundary & rollback
      expect(memDb.getTransactionTraces().length).toBe(1);
      const trace = memDb.getLastTransactionTrace();
      expect(trace).toBeTruthy();
      expect(trace!.committed).toBe(false);
      expect(trace!.rolledBack).toBe(true);
      expect(trace!.error).toBeInstanceOf(EnterpriseSchemaGuardError);
      expect((trace!.error as EnterpriseSchemaGuardError).code).toBe('enterprise_plugin_required');
    });

    it('denies share with plugin authorizeCloudDocShareInTx returning 403 or 409, rolling back transaction and speculative writes', async () => {
      let authorizedTx: Database | null = null;
      const mockPlugin: EnterpriseServerPlugin = {
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        authorizeCloudDocShareInTx: async (tx, ctx) => {
          authorizedTx = tx;
          // Perform a speculative in-transaction write to verify causal transactional rollback
          await tx.execute(
            `INSERT INTO cloud_doc_shares (id, target_kind, target_id, share_mode, target_team_id, target_user_id, role, allow_download, created_by, created_at, updated_at) VALUES ('cds_speculative_deny', 'doc', '${ctx.targetUserId}', 'user', NULL, '${ctx.targetUserId}', 'viewer', false, 'owner-1', 1, 1)`,
          );
          if (ctx.targetUserId === 'user-bob') {
            return { allowed: false, status: 403, error: 'enterprise_cross_tenant_share_forbidden' };
          }
          if (ctx.targetUserId === 'user-carol') {
            return { allowed: false, status: 409, error: 'enterprise_share_conflict' };
          }
          return { allowed: true };
        },
      };
      __setLoadedEnterpriseServerPluginForTests(mockPlugin);
      memDb.setAppliedEeMigration(1);

      const createRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'PluginDenyTest.docx' }),
      });
      expect(createRes.status).toBe(201);
      const { doc } = (await createRes.json()) as { doc: { id: string } };

      const sharesBefore = memDb.shares.size;
      memDb.clearTransactionTraces();

      // 403 case
      const res403 = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
        }),
      });
      expect(res403.status).toBe(403);
      expect(await res403.json()).toEqual({ error: 'enterprise_cross_tenant_share_forbidden' });

      const trace403 = memDb.getLastTransactionTrace();
      expect(trace403).toBeTruthy();
      expect(trace403!.committed).toBe(false);
      expect(trace403!.rolledBack).toBe(true);
      expect(authorizedTx).toBe(trace403!.tx);
      expect(authorizedTx).not.toBe(memDb.db);
      // Speculative in-tx write was rolled back and is not in memDb.shares
      expect(memDb.shares.has('cds_speculative_deny')).toBe(false);
      expect(memDb.shares.size).toBe(sharesBefore);

      // 409 case
      memDb.clearTransactionTraces();
      const res409 = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-carol',
          role: 'editor',
        }),
      });
      expect(res409.status).toBe(409);
      expect(await res409.json()).toEqual({ error: 'enterprise_share_conflict' });

      const trace409 = memDb.getLastTransactionTrace();
      expect(trace409).toBeTruthy();
      expect(trace409!.committed).toBe(false);
      expect(trace409!.rolledBack).toBe(true);
      expect(memDb.shares.has('cds_speculative_deny')).toBe(false);
      expect(memDb.shares.size).toBe(sharesBefore);
    });

    it('resolves directory user via plugin.resolveLoginUser fallback and authorizes share in same transaction', async () => {
      let resolvedTx: Database | null = null;
      let authorizedTx: Database | null = null;
      const mockPlugin: EnterpriseServerPlugin = {
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 1, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        resolveLoginUser: async (tx, identifier) => {
          resolvedTx = tx;
          if (identifier === 'david@acme.corp') {
            return {
              id: 'user-david-ee',
              username: 'david@acme.corp',
              display_name: 'David Acme',
              status: 'active',
              is_admin: false,
              sessions_valid_after: 0,
            };
          }
          return null;
        },
        authorizeCloudDocShareInTx: async (tx, ctx) => {
          authorizedTx = tx;
          expect(ctx.actorUserId).toBe('owner-1');
          expect(ctx.targetUserId).toBe('user-david-ee');
          expect(ctx.shareMode).toBe('user');
          return { allowed: true };
        },
      };
      __setLoadedEnterpriseServerPluginForTests(mockPlugin);
      memDb.setAppliedEeMigration(1);

      const createRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'EnterpriseDirectoryShare.docx' }),
      });
      expect(createRes.status).toBe(201);
      const { doc } = (await createRes.json()) as { doc: { id: string } };

      memDb.clearTransactionTraces();

      const shareRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUsername: 'david@acme.corp',
          role: 'editor',
          allowDownload: true,
        }),
      });
      expect(shareRes.status).toBe(201);
      const { share } = (await shareRes.json()) as { share: { id: string; targetUserId?: string; role: string } };
      expect(share.targetUserId).toBe('user-david-ee');
      expect(share.role).toBe('editor');
      expect(memDb.shares.get(share.id)?.target_user_id).toBe('user-david-ee');

      // Verify single transaction commit and that both plugin callbacks received the transaction tx
      expect(memDb.getTransactionTraces().length).toBe(1);
      const trace = memDb.getLastTransactionTrace();
      expect(trace).toBeTruthy();
      expect(trace!.committed).toBe(true);
      expect(trace!.rolledBack).toBe(false);
      expect(trace!.tx).not.toBe(memDb.db);
      expect(resolvedTx).toBe(trace!.tx);
      expect(authorizedTx).toBe(trace!.tx);
    });

    it('unifies GET /cloud-docs/teams and POST /cloud-docs/shares via resolveCloudDocShareableTeams with identical context and OSS fallback', async () => {
      memDb.teams.set('team-managed-sub', { id: 'team-managed-sub', name: 'Managed Subteam', owner_id: 'user-carol' });
      memDb.teams.set('team-unlisted', { id: 'team-unlisted', name: 'Other Org', owner_id: 'user-carol' });

      const createRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'TeamUnified.docx' }),
      });
      expect(createRes.status).toBe(201);
      const { doc } = (await createRes.json()) as { doc: { id: string } };

      // 1. Without plugin: OSS returns only direct team (`team-1`) and rejects non-member team (`team-managed-sub`)
      const ossListRes = await app.request('/api/cloud-docs/teams', {
        headers: bearerHeader('owner-1'),
      });
      expect(ossListRes.status).toBe(200);
      expect(await ossListRes.json()).toEqual({
        teams: [{ id: 'team-1', name: 'Ops Group', role: 'owner' }],
      });

      const ossRejectRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-managed-sub',
          role: 'viewer',
        }),
      });
      expect(ossRejectRes.status).toBe(403);

      // 2. Plugin returning null keeps exact OSS behavior
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        resolveCloudDocShareableTeams: async () => null,
      });
      const nullPluginList = await app.request('/api/cloud-docs/teams', {
        headers: bearerHeader('owner-1'),
      });
      expect(await nullPluginList.json()).toEqual({
        teams: [{ id: 'team-1', name: 'Ops Group', role: 'owner' }],
      });
      const nullPluginPost = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-managed-sub',
          role: 'viewer',
        }),
      });
      expect(nullPluginPost.status).toBe(403);

      // 3. Plugin returning extra authorized teams receives identical (userId, docId=undefined) context in GET & POST
      const resolverCalls: Array<{ route: string; userId: string; docId: string | undefined }> = [];
      let currentRoute = 'GET /teams';
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        resolveCloudDocShareableTeams: async (_db, userId, docId) => {
          resolverCalls.push({ route: currentRoute, userId, docId });
          // Intentional adversarial check: only authorize if caller context matches GET /teams (no docId skew)
          if (docId !== undefined) return [];
          return [{ id: 'team-managed-sub', name: 'Managed Subteam', role: 'admin' }];
        },
      });

      const pluginListRes = await app.request('/api/cloud-docs/teams', {
        headers: bearerHeader('owner-1'),
      });
      expect(pluginListRes.status).toBe(200);
      expect(await pluginListRes.json()).toEqual({
        teams: [
          { id: 'team-managed-sub', name: 'Managed Subteam', role: 'admin' },
          { id: 'team-1', name: 'Ops Group', role: 'owner' },
        ],
      });

      currentRoute = 'POST /shares';
      const pluginPostManaged = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-managed-sub',
          role: 'viewer',
        }),
      });
      expect(pluginPostManaged.status).toBe(201);

      // Direct-member team stays shareable alongside plugin teams, while unlisted team stays rejected
      const pluginPostDirect = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-1',
          role: 'viewer',
        }),
      });
      expect(pluginPostDirect.status).toBe(201);

      const pluginPostUnlisted = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-unlisted',
          role: 'viewer',
        }),
      });
      expect(pluginPostUnlisted.status).toBe(403);

      expect(resolverCalls).toEqual([
        { route: 'GET /teams', userId: 'owner-1', docId: undefined },
        { route: 'POST /shares', userId: 'owner-1', docId: undefined },
        { route: 'POST /shares', userId: 'owner-1', docId: undefined },
        { route: 'POST /shares', userId: 'owner-1', docId: undefined },
      ]);

      // 4. Eligibility parity boundary: authorizeCloudDocShareInTx keeps independent 403/409
      // write-time enforcement even when listShareableTeams still lists the candidate team.
      let policyDeniesManagedTeam = true;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        resolveCloudDocShareableTeams: async () => [
          { id: 'team-managed-sub', name: 'Managed Subteam', role: 'admin' },
        ],
        authorizeCloudDocShareInTx: async (_tx, ctx) => {
          if (policyDeniesManagedTeam && ctx.targetTeamId === 'team-managed-sub') {
            return { allowed: false, status: 403, error: 'enterprise_share_policy_denied' };
          }
          return { allowed: true };
        },
      });
      const parityListWhileDenied = await app.request('/api/cloud-docs/teams', {
        headers: bearerHeader('owner-1'),
      });
      expect(parityListWhileDenied.status).toBe(200);
      expect(((await parityListWhileDenied.json()) as { teams: Array<{ id: string }> }).teams.map((t) => t.id)).toContain('team-managed-sub');
      const policyDeniedPost = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-managed-sub',
          role: 'viewer',
        }),
      });
      expect(policyDeniedPost.status).toBe(403);
      expect(await policyDeniedPost.json()).toEqual({ error: 'enterprise_share_policy_denied' });
      policyDeniesManagedTeam = false;
    });

    it('preserves OSS updatedAt refresh on duplicate POST without plugin while skipping hook on exact no-op with plugin', async () => {
      const createRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'RepeatShareNoop.docx' }),
      });
      expect(createRes.status).toBe(201);
      const { doc } = (await createRes.json()) as { doc: { id: string } };

      const baseNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now');
      nowSpy.mockReturnValue(baseNow);

      // 1. Standalone OSS (plugin === null): initial POST + later duplicate POST must still execute UPDATE and bump updatedAt
      __setLoadedEnterpriseServerPluginForTests(null);
      const ossFirstRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(ossFirstRes.status).toBe(201);
      const { share: ossFirstShare } = (await ossFirstRes.json()) as { share: { id: string; updatedAt: number } };

      nowSpy.mockReturnValue(baseNow + 5000);
      memDb.clearTransactionTraces();
      const ossRepeatRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(ossRepeatRes.status).toBe(201);
      const { share: ossRepeatShare } = (await ossRepeatRes.json()) as { share: { id: string; updatedAt: number } };
      expect(ossRepeatShare.id).toBe(ossFirstShare.id);
      expect(ossRepeatShare.updatedAt).toBe(baseNow + 5000);
      expect(ossRepeatShare.updatedAt).toBeGreaterThan(ossFirstShare.updatedAt);
      expect(
        memDb.getLastTransactionTrace()!.executes.some((e) => e.sql.includes('UPDATE cloud_doc_shares')),
      ).toBe(true);

      // 2. With plugin: exact duplicate POST also refreshes updatedAt, while suppressing onCloudDocShareChangedInTx
      const hookCalls: unknown[] = [];
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        onCloudDocShareChangedInTx: async (_tx, change) => {
          hookCalls.push(change);
        },
      });
      nowSpy.mockReturnValue(baseNow + 10000);
      const pluginRepeatRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(pluginRepeatRes.status).toBe(201);
      const { share: pluginRepeatShare } = (await pluginRepeatRes.json()) as { share: { id: string; updatedAt: number } };
      expect(pluginRepeatShare.id).toBe(ossFirstShare.id);
      expect(pluginRepeatShare.updatedAt).toBe(baseNow + 10000);
      expect(hookCalls).toHaveLength(0);
    });

    it('invokes onCloudDocShareChangedInTx in-tx across grant, allowDownload update, role change, revoke, doc delete, and folder delete while skipping exact no-ops and rolling back on throw', async () => {
      const recorded: Array<{ change: unknown; tx: Database }> = [];
      let throwNextChange = false;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        onCloudDocShareChangedInTx: async (tx, change) => {
          recorded.push({ change, tx });
          if (throwNextChange) {
            throwNextChange = false;
            throw new Error('simulated_outbox_hook_failure');
          }
        },
      });

      const docRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'HookLifecycle.docx' }),
      });
      const { doc } = (await docRes.json()) as { doc: { id: string } };

      // 1. Throwing on initial grant rolls back share completely
      throwNextChange = true;
      memDb.clearTransactionTraces();
      const failedGrant = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'editor',
          allowDownload: true,
        }),
      });
      expect(failedGrant.status).toBe(500);
      expect(memDb.shares.size).toBe(0);
      expect(memDb.getLastTransactionTrace()?.rolledBack).toBe(true);
      recorded.length = 0;

      // 2. Grant user share -> changeKind='grant'
      const grantRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'editor',
          allowDownload: true,
        }),
      });
      expect(grantRes.status).toBe(201);
      const { share } = (await grantRes.json()) as { share: { id: string } };
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.tx).not.toBe(memDb.db);
      expect(recorded[0]!.change).toEqual({
        changeKind: 'grant',
        actorUserId: 'owner-1',
        targetKind: 'doc',
        targetId: doc.id,
        shareId: share.id,
        shareMode: 'user',
        targetTeamId: null,
        targetUserId: 'user-bob',
        previousRole: null,
        newRole: 'editor',
        previousAllowDownload: null,
        newAllowDownload: true,
      });

      // 3. Exact no-op (same role='editor', same allowDownload=true) -> hook skipped, HTTP 201 returned
      const noopRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'editor',
          allowDownload: true,
        }),
      });
      expect(noopRes.status).toBe(201);
      expect(recorded).toHaveLength(1);

      // 4. Same role (`editor`) changing ONLY allowDownload=false -> real change (`changeKind='update'`)
      const dlUpdateRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'editor',
          allowDownload: false,
        }),
      });
      expect(dlUpdateRes.status).toBe(201);
      expect(recorded).toHaveLength(2);
      expect(recorded[1]!.change).toMatchObject({
        changeKind: 'update',
        previousRole: 'editor',
        newRole: 'editor',
        previousAllowDownload: true,
        newAllowDownload: false,
      });

      // 5. Role downgrade (`editor -> viewer`), throw rolls back cleanly, then succeed
      throwNextChange = true;
      const failedDowngrade = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
          allowDownload: false,
        }),
      });
      expect(failedDowngrade.status).toBe(500);
      expect(memDb.shares.get(share.id)?.role).toBe('editor');

      const downgradeRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
          allowDownload: false,
        }),
      });
      expect(downgradeRes.status).toBe(201);
      expect(recorded.at(-1)?.change).toMatchObject({
        changeKind: 'update',
        previousRole: 'editor',
        newRole: 'viewer',
        previousAllowDownload: false,
        newAllowDownload: false,
      });

      // 6. Revoke: throwing hook rolls back `revoked_at`, then succeeding revoke records old role & null newRole
      throwNextChange = true;
      const failedRevoke = await app.request(`/api/cloud-docs/shares/${share.id}`, {
        method: 'DELETE',
        headers: bearerHeader('owner-1'),
      });
      expect(failedRevoke.status).toBe(500);
      expect(memDb.shares.get(share.id)?.revoked_at).toBeNull();

      const revokeRes = await app.request(`/api/cloud-docs/shares/${share.id}`, {
        method: 'DELETE',
        headers: bearerHeader('owner-1'),
      });
      expect(revokeRes.status).toBe(200);
      expect(memDb.shares.get(share.id)?.revoked_at).not.toBeNull();
      expect(recorded.at(-1)?.change).toEqual({
        changeKind: 'revoke',
        actorUserId: 'owner-1',
        targetKind: 'doc',
        targetId: doc.id,
        shareId: share.id,
        shareMode: 'user',
        targetTeamId: null,
        targetUserId: 'user-bob',
        previousRole: 'viewer',
        newRole: null,
        previousAllowDownload: false,
        newAllowDownload: null,
      });

      // 7. Re-share then delete doc -> changeKind='doc_delete' (rollback if hook throws, commit when clean)
      const reGrant = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'team-1',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(reGrant.status).toBe(201);
      const { share: teamShare } = (await reGrant.json()) as { share: { id: string } };

      throwNextChange = true;
      const failedDocDelete = await app.request(`/api/cloud-docs/${doc.id}`, {
        method: 'DELETE',
        headers: bearerHeader('owner-1'),
      });
      expect(failedDocDelete.status).toBe(500);
      expect(memDb.docs.has(doc.id)).toBe(true);
      expect(memDb.shares.has(teamShare.id)).toBe(true);

      const docDeleteRes = await app.request(`/api/cloud-docs/${doc.id}`, {
        method: 'DELETE',
        headers: bearerHeader('owner-1'),
      });
      expect(docDeleteRes.status).toBe(200);
      expect(memDb.docs.has(doc.id)).toBe(false);
      expect(recorded.at(-1)?.change).toMatchObject({
        changeKind: 'doc_delete',
        targetKind: 'doc',
        targetId: doc.id,
        shareId: teamShare.id,
        shareMode: 'team',
        targetTeamId: 'team-1',
        previousRole: 'viewer',
        newRole: null,
      });

      // 8. Nested folder tree delete (parent -> child -> doc) locks descendants BEFORE reading activeShares
      const folderRes = await app.request('/api/cloud-docs/folders', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'SharedFolder' }),
      });
      const { folder } = (await folderRes.json()) as { folder: { id: string } };
      const childFolderRes = await app.request('/api/cloud-docs/folders', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'NestedChild', parentId: folder.id }),
      });
      const { folder: childFolder } = (await childFolderRes.json()) as { folder: { id: string } };
      const nestedDocRes = await app.request('/api/cloud-docs/blank', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'docx', name: 'NestedLeaf.docx', folderId: childFolder.id }),
      });
      const { doc: nestedDoc } = (await nestedDocRes.json()) as { doc: { id: string } };

      const folderShareRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'folder',
          targetId: folder.id,
          shareMode: 'team',
          targetTeamId: 'team-1',
          role: 'editor',
          allowDownload: false,
        }),
      });
      const { share: folderShare } = (await folderShareRes.json()) as { share: { id: string } };
      const nestedDocShareRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: nestedDoc.id,
          shareMode: 'user',
          targetUserId: 'user-bob',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      const { share: nestedDocShare } = (await nestedDocShareRes.json()) as { share: { id: string } };

      recorded.length = 0;
      memDb.clearTransactionTraces();
      const folderDeleteRes = await app.request(`/api/cloud-docs/folders/${folder.id}`, {
        method: 'DELETE',
        headers: bearerHeader('owner-1'),
      });
      expect(folderDeleteRes.status).toBe(200);
      expect(recorded).toHaveLength(2);
      expect(recorded[0]!.change).toMatchObject({
        changeKind: 'folder_delete',
        targetKind: 'doc',
        targetId: nestedDoc.id,
        shareId: nestedDocShare.id,
        previousRole: 'viewer',
        newRole: null,
      });
      expect(recorded[1]!.change).toMatchObject({
        changeKind: 'folder_delete',
        targetKind: 'folder',
        targetId: folder.id,
        shareId: folderShare.id,
        targetTeamId: 'team-1',
        previousRole: 'editor',
        newRole: null,
        previousAllowDownload: false,
        newAllowDownload: null,
      });
      const folderDelTrace = memDb.getLastTransactionTrace()!;
      const normSql = (s: string) => s.replace(/\s+/g, ' ').trim();
      const lockFoldersIdx = folderDelTrace.queries.findIndex((q) =>
        normSql(q.sql).includes('FROM cloud_doc_folders WHERE user_id = $1 AND parent_id = ANY($2::text[]) ORDER BY id ASC FOR UPDATE'),
      );
      const lockDocsIdx = folderDelTrace.queries.findIndex((q) =>
        normSql(q.sql).includes('FROM cloud_docs WHERE user_id = $1 AND folder_id = ANY($2::text[]) ORDER BY id ASC FOR UPDATE'),
      );
      const readSharesIdx = folderDelTrace.queries.findIndex((q) =>
        normSql(q.sql).includes('FROM cloud_doc_shares WHERE target_kind = $1 AND target_id = $2'),
      );
      expect(lockFoldersIdx).toBeGreaterThanOrEqual(0);
      expect(lockDocsIdx).toBeGreaterThan(lockFoldersIdx);
      expect(readSharesIdx).toBeGreaterThan(lockDocsIdx);
    });
  });
});
