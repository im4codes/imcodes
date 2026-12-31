import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { buildApp, buildInternalWopiApp, closeHttpServersWithBoundedDrain, resolveInternalWopiListenConfig } from '../src/index.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt, verifyJwt, sha256Hex } from '../src/security/crypto.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { WsBridge } from '../src/ws/bridge.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { buildCloudDocBytesFromContent } from '../src/services/cloud-doc-content.js';
import type { CloudDocRow, RecentDocumentRow } from '../src/db/cloud-docs.js';
import {
  clearCollaboraDiscoveryCache,
  COLLABORA_MOBILE_UI_DEFAULTS,
  CSP_TRUSTED_NATIVE_FRAME_ANCESTORS,
  buildCollaboraEditorUrl,
  getCollaboraDiscoveryActionUrl,
  parseCollaboraDiscoveryXml,
  resolveAllowedClientOrigin,
  resolveCollaboraTrustedOrigins,
  resolveCollaboraUrls,
  resolveCollaboraWopiSecret,
  resolvePostMessageOrigin,
  resolveRequestWopiPostMessageOrigin,
  rewriteCollaboraActionUrl,
  WopiLockManager,
  wopiLockManager,
} from '../src/services/collabora-wopi.js';
import { commitServerFileFromWopi, resetOnlyOfficeDocumentKeyCacheForTests, writeFileToDaemon } from '../src/routes/onlyoffice.js';
import {
  clearCollaboraBrandingProxyCacheForTests,
  rewriteCollaboraCspHeader,
  rewriteCollaboraCoolHtml,
} from '../src/routes/collabora-proxy.js';
import { CLOUD_DOC_ERROR_CODES, CLOUD_DOCS_MAX_UPLOAD_BYTES } from '../../shared/cloud-docs.js';
import { FS_CONDITIONAL_WRITE_CAPABILITY_V1, resolveOfficeEngine } from '../../shared/office-engine.js';
import { resolveOnlyOfficeEffectiveMode } from '../../shared/onlyoffice-service.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { resolveRequestServerOrigin } from '../src/security/server-url.js';
import { createProjectFileHandleFromValidatedPath, handleFileDownloadStream } from '../../src/daemon/file-transfer-handler.js';

const JWT_KEY = 'collabora-wopi-test-signing-key-32chars!!';
const EXPLICIT_WOPI_SECRET = 'collabora-explicit-wopi-secret-32chars!!';

// Matches upstream Collabora discovery.xml shape (<proof-key>, PDF action="view_comment")
const UPSTREAM_DISCOVERY_XML = `<?xml version="1.0" encoding="utf-8"?>
<wopi-discovery>
  <proof-key oldmodulus="abc" modulus="def"/>
  <net-zone name="external-https">
    <app name="application/vnd.openxmlformats-officedocument.wordprocessingml.document">
      <action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/collabora/browser/deadbeef/cool.html?"/>
      <action ext="docx" name="view" urlsrc="http://collabora.internal:9980/collabora/browser/deadbeef/cool.html?permission=readonly"/>
    </app>
    <app name="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">
      <action ext="xlsx" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
    </app>
    <app name="application/pdf">
      <action ext="pdf" name="view_comment" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
    </app>
    <app name="text/markdown">
      <action ext="md" name="edit" urlsrc="http://collabora.internal:9980/collabora/browser/deadbeef/cool.html?"/>
    </app>
  </net-zone>
</wopi-discovery>`;

function createWopiTestDb() {
  const users = new Map<string, {
    id: string;
    username: string;
    display_name: string;
    status: string;
    sessions_valid_after: number;
    password_must_change: boolean;
    is_admin: boolean;
  }>([
    ['owner-1', { id: 'owner-1', username: 'alice', display_name: 'Alice', status: 'active', sessions_valid_after: 0, password_must_change: false, is_admin: false }],
    ['user-bob', { id: 'user-bob', username: 'bob', display_name: 'Bob', status: 'active', sessions_valid_after: 0, password_must_change: false, is_admin: false }],
  ]);

  const servers = new Map<string, {
    id: string;
    name: string;
    user_id: string;
    team_id: string | null;
    token_hash: string;
  }>([
    ['srv-1', { id: 'srv-1', name: 'Node 1', user_id: 'owner-1', team_id: null, token_hash: sha256Hex('srv-secret') }],
  ]);

  const docs = new Map<string, CloudDocRow>();
  const recents = new Map<string, RecentDocumentRow>();
  const cloudShares = new Map<string, {
    id: string;
    target_kind: 'doc' | 'folder';
    target_id: string;
    share_mode: 'user' | 'team';
    target_user_id: string | null;
    target_team_id: string | null;
    role: 'viewer' | 'editor';
    allow_download: boolean;
    revoked_at: number | null;
  }>();
  const docShares = new Map<string, {
    id: string;
    server_id: string;
    target_kind: 'file' | 'folder';
    target_path: string;
    share_mode: 'user' | 'team' | 'external_link' | 'magic_invite';
    target_user_id: string;
    participant_label: string | null;
    role: 'viewer' | 'editor';
    allow_download: boolean;
    expires_at: number | null;
    revoked_at: number | null;
    redeemed_by_user_id: string | null;
  }>();
  const rooms = new Map<string, Record<string, unknown>>();
  const wopiLocks = new Map<string, {
    file_id: string;
    doc_id: string | null;
    lock_id: string;
    lock_instance_id?: string | null;
    base_version: number | null;
    expires_at: number;
    updated_at: number;
  }>();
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
  let wopiDbLocksReady = false;

  const db = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = sql.replace(/\s+/g, ' ').trim();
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
      if (s.includes('FROM cloud_doc_shares WHERE target_kind =')) {
        const [targetKind, targetId] = params as [string, string];
        return [...cloudShares.values()].filter(
          (r) => r.revoked_at === null && r.target_kind === targetKind && r.target_id === targetId,
        ) as unknown as T[];
      }
      if (s.includes('FROM document_shares WHERE server_id = $1')) {
        const [serverId, now, userId] = params as [string, number, string];
        return [...docShares.values()].filter(
          (r) =>
            r.server_id === serverId
            && r.revoked_at === null
            && (r.expires_at === null || r.expires_at > now)
            && (r.target_user_id === userId || r.target_user_id === '*'),
        ) as unknown as T[];
      }
      if (s.includes('FROM recent_documents WHERE user_id = $1')) {
        const [userId] = params as [string];
        return [...recents.values()].filter((r) => r.user_id === userId) as unknown as T[];
      }
      return [] as T[];
    },

    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users WHERE id = $1')) {
        return (users.get(params[0] as string) ?? null) as unknown as T | null;
      }
      if (s === 'SELECT name FROM servers WHERE id = $1') {
        const srv = servers.get(params[0] as string);
        return (srv ? { name: srv.name } : null) as unknown as T | null;
      }
      if (s === 'SELECT * FROM servers WHERE id = $1') {
        return (servers.get(params[0] as string) ?? null) as unknown as T | null;
      }
      if (s.includes('FROM servers WHERE id = $1') && s.includes('owner_status')) {
        const srv = servers.get(params[0] as string);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(params[1] as string) : undefined;
        return {
          id: srv.id,
          user_id: srv.user_id,
          token_hash: srv.token_hash,
          node_role: 'full',
          os: null,
          revoked_at: null,
          owner_status: owner?.status ?? null,
          actor_status: actor?.status ?? null,
        } as unknown as T;
      }
      if (s.includes('FROM servers s') && s.includes('WHERE s.id = $1')) {
        const srv = servers.get(params[0] as string);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(params[1] as string) : undefined;
        return {
          user_id: srv.user_id,
          team_id: srv.team_id,
          owner_status: owner?.status ?? null,
          actor_status: actor?.status ?? null,
          team_role: null,
        } as unknown as T;
      }
      if (s.includes('FROM cloud_docs WHERE id = $1')) {
        const d = docs.get(params[0] as string);
        if (!d) return null;
        if (s.includes('AND user_id = $2') && d.user_id !== params[1]) return null;
        return { ...d } as unknown as T;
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
        return { wopi_db_locks_ready: wopiDbLocksReady } as unknown as T;
      }
      if (s.includes('FROM onlyoffice_rooms WHERE server_id = $1 AND path = $2')) {
        const [sid, p] = params as [string, string];
        return (rooms.get(`${sid}:${p}`) ?? null) as unknown as T | null;
      }
      if (s.startsWith('UPDATE cloud_docs SET storage_key = $1') && !s.includes('CASE WHEN ai_summary_source')) {
        const [storage_key, size_bytes, content_sha256, doc_version, updated_at, id, userId, expectedVersion] =
          params as [string, number, string, number, number, string, string, number];
        const row = docs.get(id);
        if (!row || row.user_id !== userId || Number(row.doc_version) !== expectedVersion) {
          return null;
        }
        row.storage_key = storage_key;
        row.size_bytes = size_bytes;
        row.content_sha256 = content_sha256;
        row.doc_version = doc_version;
        row.updated_at = updated_at;
        return { ...row } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET ')) {
        const whereIdx = s.indexOf(' WHERE ');
        const setPart = s.slice(s.indexOf('SET ') + 4, whereIdx);
        const wherePart = s.slice(whereIdx + 7);
        const idMatch = /\bid = \$(\d+)/.exec(wherePart);
        const id = idMatch ? (params[Number(idMatch[1]) - 1] as string) : undefined;
        const row = id ? docs.get(id) : undefined;
        if (!row) return null;
        const shaMatch = /\bcontent_sha256 = \$(\d+)/.exec(wherePart);
        if (shaMatch && row.content_sha256 !== params[Number(shaMatch[1]) - 1]) return null;
        if (wherePart.includes("ai_summary_source = 'auto'") && row.ai_summary_source !== 'auto') return null;
        const prevSha = row.content_sha256;
        const nextSha = typeof params[2] === 'string' ? params[2] : prevSha;
        for (const m of setPart.matchAll(/(\w+) = \$(\d+)/g)) {
          (row as unknown as Record<string, unknown>)[m[1]!] = params[Number(m[2]) - 1];
        }
        const caseAutoMatch = /ai_summary = CASE WHEN ai_summary_source = 'auto'.*? THEN \$(\d+)/.exec(setPart);
        const alreadyVerifiedSameSha = prevSha === nextSha
          && row.ai_summary_content_sha256 === nextSha
          && Boolean(row.ai_summary?.trim());
        if (caseAutoMatch && row.ai_summary_source === 'auto' && !alreadyVerifiedSameSha) {
          row.ai_summary = params[Number(caseAutoMatch[1]) - 1] as string;
        }
        if (row.ai_summary_source === 'auto' && prevSha !== nextSha && setPart.includes('ai_summary_content_sha256 = CASE')) {
          row.ai_summary_content_sha256 = null;
        }
        if (setPart.includes('write_lease_token = NULL')) {
          row.write_lease_token = null;
          row.write_lease_expires_at = null;
        }
        return { ...row } as unknown as T | null;
      }
      if (s.includes('FROM recent_documents WHERE user_id = $1 AND source_key = $2')) {
        const [userId, sourceKey] = params as [string, string];
        const row = recents.get(`${userId}:${sourceKey}`) ?? null;
        return (row ? { ...row } : null) as unknown as T | null;
      }
      return null;
    },

    execute: async (sql: string, params: unknown[] = []): Promise<{ changes: number }> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO recent_documents')) {
        const [
          id, user_id, source_kind, source_key, server_id, server_name, session_name,
          file_path, cloud_doc_id, title, mime_type, open_mode, last_opened_at, created_at, opened_with_onlyoffice,
        ] = params as [
          string, string, 'cloud_doc' | 'server_file', string, string | null, string | null, string | null,
          string | null, string | null, string, string | null, 'view' | 'edit', number, number, boolean,
        ];
        const row: RecentDocumentRow = {
          id,
          user_id,
          source_kind,
          source_key,
          server_id,
          server_name,
          session_name,
          file_path,
          cloud_doc_id,
          title,
          mime_type,
          open_mode,
          open_count: 1,
          opened_with_onlyoffice,
          last_opened_at,
          created_at,
        };
        recents.set(`${user_id}:${source_key}`, row);
        return { changes: 1 };
      }
      if (s.includes('INSERT INTO onlyoffice_rooms')) {
        const [serverId, filePath] = params as [string, string];
        rooms.set(`${serverId}:${filePath}`, {
          server_id: serverId,
          path: filePath,
          room_key: params[2],
          committed_hash: params[3],
          session_epoch: params[4],
          commit_seq: params[5],
          updated_at: params[7],
        });
        return { changes: 1 };
      }
      if (s.includes('DELETE FROM onlyoffice_commit_journal')) {
        return { changes: 1 };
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
      if (s.startsWith('UPDATE cloud_doc_wopi_locks SET base_version = $1')) {
        const [base_version, updated_at, file_id] = params as [number, number, string];
        const row = wopiLocks.get(file_id);
        if (row) {
          row.base_version = base_version;
          row.updated_at = updated_at;
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_wopi_locks WHERE file_id = $1')) {
        wopiLocks.delete(params[0] as string);
        return { changes: 1 };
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
      if (s.startsWith('DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND engine = $2')) {
        const [docId, engine] = params as [string, string];
        for (const [id, row] of editorSessions.entries()) {
          if (row.doc_id === docId && row.engine === engine) editorSessions.delete(id);
        }
        return { changes: 1 };
      }
      if (s.startsWith('UPDATE cloud_docs SET write_lease_token = NULL')) {
        const row = docs.get(params[0] as string);
        if (row) {
          row.write_lease_token = null;
          row.write_lease_expires_at = null;
        }
        return { changes: row ? 1 : 0 };
      }
      return { changes: 0 };
    },

    exec: async (): Promise<void> => {},
    transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => fn(db),
  } as unknown as Database;

  return {
    db,
    users,
    servers,
    docs,
    recents,
    cloudShares,
    docShares,
    wopiLocks,
    editorSessions,
    setWopiDbLocksReady: (v: boolean) => { wopiDbLocksReady = v; },
  };
}

function makeEnv(db: Database, storageDir: string, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    COLLABORA_WOPI_SECRET: EXPLICIT_WOPI_SECRET,
    BOT_ENCRYPTION_KEY: 'test-bot-encryption-key-32-chars!!',
    ALLOWED_ORIGINS: 'https://im.example.com',
    NODE_ENV: 'test',
    SERVER_URL: 'https://im.example.com',
    IMCODES_CLOUD_DOCS_DIR: storageDir,
    OFFICE_ENGINE: 'collabora',
    COLLABORA_ENABLED: 'true',
    COLLABORA_PUBLIC_URL: 'https://im.example.com/collabora',
    COLLABORA_INTERNAL_URL: 'http://collabora.internal:9980',
    COLLABORA_WOPI_HOST_URL: 'http://127.0.0.1:19139',
    COLLABORA_WOPI_INTERNAL_HOST: '127.0.0.1',
    COLLABORA_WOPI_INTERNAL_PORT: '19139',
    ONLYOFFICE_ENABLED: 'false',
    ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice:80',
    ...overrides,
  } as unknown as Env;
}

describe('Shared Office Engine selector', () => {
  it('enforces explicit OFFICE_ENGINE=onlyoffice (must have ONLYOFFICE_ENABLED=true) and legacy precedence strictly', () => {
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'collabora', COLLABORA_ENABLED: 'true', ONLYOFFICE_ENABLED: 'true' })).toBe('collabora');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'collabora', COLLABORA_ENABLED: 'false' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'collabora', COLLABORA_ENABLED: '0' })).toBe('none');

    // Explicit onlyoffice MUST require explicit ONLYOFFICE_ENABLED=true (omitted, '', 'false', '0', '1', bogus -> 'none')
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice', ONLYOFFICE_ENABLED: 'true', COLLABORA_ENABLED: 'true' })).toBe('onlyoffice');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice', ONLYOFFICE_ENABLED: '' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice', ONLYOFFICE_ENABLED: 'false' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice', ONLYOFFICE_ENABLED: '0' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice', ONLYOFFICE_ENABLED: '1' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'onlyoffice', ONLYOFFICE_ENABLED: 'bogus' })).toBe('none');

    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'none', ONLYOFFICE_ENABLED: 'true', COLLABORA_ENABLED: 'true' })).toBe('none');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: 'bogus', ONLYOFFICE_ENABLED: 'true' })).toBe('none');

    // Legacy precedence when OFFICE_ENGINE is unset or empty string
    expect(resolveOfficeEngine({ ONLYOFFICE_ENABLED: 'true', COLLABORA_ENABLED: 'true' })).toBe('onlyoffice');
    expect(resolveOfficeEngine({ OFFICE_ENGINE: '', ONLYOFFICE_ENABLED: 'true' })).toBe('onlyoffice');
    expect(resolveOfficeEngine({ COLLABORA_ENABLED: 'true' })).toBe('collabora');
    expect(resolveOfficeEngine({})).toBe('none');
  });

  it('defaults wopiHostUrl to private internal WOPI endpoint when COLLABORA_WOPI_HOST_URL is unset', () => {
    const resolved = resolveCollaboraUrls({
      SERVER_URL: 'https://im.example.com',
      COLLABORA_PUBLIC_URL: '',
      COLLABORA_INTERNAL_URL: '',
      COLLABORA_WOPI_HOST_URL: '',
    });
    expect(resolved.wopiHostUrl).toBe('http://127.0.0.1:19139');
  });

  it('resolves allowed multi-origin request hosts and rejects unlisted hosts safely', () => {
    const prodEnv = {
      SERVER_URL: 'https://primary.example.com',
      ALLOWED_ORIGINS: 'https://alt.example.org, https://portal.example.net',
      NODE_ENV: 'production',
    };
    expect(
      resolveRequestServerOrigin(
        { get: (k) => (k === 'resolvedHost' ? 'alt.example.org' : undefined) },
        prodEnv,
      ),
    ).toBe('https://alt.example.org');
    expect(
      resolveRequestServerOrigin(
        { req: { header: (h) => (h.toLowerCase() === 'host' ? 'portal.example.net' : undefined) } },
        prodEnv,
      ),
    ).toBe('https://portal.example.net');
    expect(
      resolveRequestServerOrigin(
        { get: (k) => (k === 'resolvedHost' ? 'evil.example.org' : undefined) },
        prodEnv,
      ),
    ).toBe('https://primary.example.com');
    expect(
      resolveRequestServerOrigin(
        { req: { header: (h) => (h.toLowerCase() === 'host' ? 'bad host/path' : undefined) } },
        prodEnv,
      ),
    ).toBe('https://primary.example.com');
    expect(
      resolveRequestServerOrigin(
        { get: (k) => (k === 'resolvedHost' ? '127.0.0.1:3000' : undefined) },
        { SERVER_URL: 'https://primary.example.com', ALLOWED_ORIGINS: 'http://127.0.0.1:3000', NODE_ENV: 'development' },
      ),
    ).toBe('http://127.0.0.1:3000');
  });

  it('rewrites default or same-origin Collabora publicUrl to allowed requestOrigin while preserving distinct custom COLLABORA_PUBLIC_URL', () => {
    const envUnset = {
      SERVER_URL: 'https://primary.example.com',
      ALLOWED_ORIGINS: 'https://alt.example.org',
      COLLABORA_PUBLIC_URL: '',
      COLLABORA_INTERNAL_URL: '',
      COLLABORA_WOPI_HOST_URL: '',
    };
    expect(resolveCollaboraUrls(envUnset, 'https://alt.example.org').publicUrl).toBe('https://alt.example.org/collabora');
    expect(resolveCollaboraUrls(envUnset, 'https://evil.example.com').publicUrl).toBe('https://primary.example.com/collabora');

    const envSameOrigin = {
      ...envUnset,
      COLLABORA_PUBLIC_URL: 'https://primary.example.com/office',
    };
    expect(resolveCollaboraUrls(envSameOrigin, 'https://alt.example.org').publicUrl).toBe('https://alt.example.org/office');

    const envDistinctCustom = {
      ...envUnset,
      COLLABORA_PUBLIC_URL: 'https://docs.example.net/collabora',
    };
    expect(resolveCollaboraUrls(envDistinctCustom, 'https://alt.example.org').publicUrl).toBe('https://docs.example.net/collabora');
  });

  it('rewrites cached primary-origin Collabora discovery URLs across primary, allowed alternate, and unlisted origins without duplicating prefixes', async () => {
    clearCollaboraDiscoveryCache();
    const discoveryXml = `<?xml version="1.0" encoding="utf-8"?>
<wopi-discovery>
  <net-zone name="external-https">
    <app name="wordprocessing">
      <action ext="docx" name="edit" urlsrc="https://primary.example.org/office/browser/v/cool.html?x=1"/>
    </app>
  </net-zone>
</wopi-discovery>`;
    const fetchMock = vi.fn(async () => new Response(discoveryXml, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const envConfig = {
        SERVER_URL: 'https://primary.example.org',
        ALLOWED_ORIGINS: 'https://second.example.org',
        COLLABORA_PUBLIC_URL: 'https://primary.example.org/office',
        COLLABORA_INTERNAL_URL: 'http://collabora.internal:9980',
        COLLABORA_WOPI_HOST_URL: 'http://127.0.0.1:19139',
      };

      await expect(
        getCollaboraDiscoveryActionUrl(envConfig, 'docx', 'edit', { requestOrigin: 'https://primary.example.org' }),
      ).resolves.toEqual({
        status: 'ok',
        actionUrl: 'https://primary.example.org/office/browser/v/cool.html?x=1',
        resolvedMode: 'edit',
      });

      await expect(
        getCollaboraDiscoveryActionUrl(envConfig, 'docx', 'edit', { requestOrigin: 'https://second.example.org' }),
      ).resolves.toEqual({
        status: 'ok',
        actionUrl: 'https://second.example.org/office/browser/v/cool.html?x=1',
        resolvedMode: 'edit',
      });

      await expect(
        getCollaboraDiscoveryActionUrl(envConfig, 'docx', 'edit', { requestOrigin: 'https://unlisted.example.com' }),
      ).resolves.toEqual({
        status: 'ok',
        actionUrl: 'https://primary.example.org/office/browser/v/cool.html?x=1',
        resolvedMode: 'edit',
      });

      // Distinct external COLLABORA_PUBLIC_URL remains untouched even for allowed alternate requestOrigin
      clearCollaboraDiscoveryCache();
      const externalEnv = {
        ...envConfig,
        COLLABORA_PUBLIC_URL: 'https://docs.example.net/office',
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            `<?xml version="1.0" encoding="utf-8"?><wopi-discovery><net-zone name="external-https"><app name="wordprocessing"><action ext="docx" name="edit" urlsrc="https://docs.example.net/office/browser/v/cool.html?x=1"/></app></net-zone></wopi-discovery>`,
            { status: 200 },
          ),
        ),
      );
      await expect(
        getCollaboraDiscoveryActionUrl(externalEnv, 'docx', 'edit', { requestOrigin: 'https://second.example.org' }),
      ).resolves.toEqual({
        status: 'ok',
        actionUrl: 'https://docs.example.net/office/browser/v/cool.html?x=1',
        resolvedMode: 'edit',
      });

      // Unrelated evil discovery origin still fails closed cleanly
      clearCollaboraDiscoveryCache();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            `<?xml version="1.0" encoding="utf-8"?><wopi-discovery><net-zone name="external-https"><app name="wordprocessing"><action ext="docx" name="edit" urlsrc="https://evil.example.com/office/browser/v/cool.html?x=1"/></app></net-zone></wopi-discovery>`,
            { status: 200 },
          ),
        ),
      );
      await expect(
        getCollaboraDiscoveryActionUrl(envConfig, 'docx', 'edit', { requestOrigin: 'https://second.example.org' }),
      ).resolves.toEqual({ status: 'unavailable' });
    } finally {
      vi.unstubAllGlobals();
      clearCollaboraDiscoveryCache();
    }
  });
});

describe('Collabora Discovery, Security & WOPI Lock Manager', () => {
  beforeEach(() => {
    clearCollaboraDiscoveryCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearCollaboraDiscoveryCache();
  });

  it('rejects malformed attributes, closing-tag attrs, over-deep actions, DOCTYPE/entities, and enforces origin allowlist', () => {
    const parsed = parseCollaboraDiscoveryXml(UPSTREAM_DISCOVERY_XML);
    expect(parsed.get('docx')?.get('edit')).toBe('http://collabora.internal:9980/collabora/browser/deadbeef/cool.html?');
    expect(parsed.get('pdf')?.get('view_comment')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?');

    // Structural, attribute, depth, and entity hardening (returns empty Map)
    expect(parseCollaboraDiscoveryXml('<!DOCTYPE foo><wopi-discovery><net-zone><app><action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></app></net-zone></wopi-discovery>').size).toBe(0);
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><app><action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/>').size).toBe(0);
    expect(parseCollaboraDiscoveryXml('<action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/>').size).toBe(0);
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></net-zone></wopi-discovery>').size).toBe(0);
    // Depth > 3 rejected
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><app><extra><action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></extra></app></net-zone></wopi-discovery>').size).toBe(0);
    // Unconsumed / unquoted / duplicate attribute tokens rejected
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><app><action ext="docx" ??? name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></app></net-zone></wopi-discovery>').size).toBe(0);
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><app><action ext=docx name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></app></net-zone></wopi-discovery>').size).toBe(0);
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><app><action ext="docx" ext="pdf" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></app></net-zone></wopi-discovery>').size).toBe(0);
    // Closing tag attributes rejected
    expect(parseCollaboraDiscoveryXml('<wopi-discovery><net-zone><app><action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/></app foo="1"></net-zone></wopi-discovery>').size).toBe(0);

    expect(
      rewriteCollaboraActionUrl(
        'http://collabora.internal:9980/collabora/browser/deadbeef/cool.html?',
        'https://im.example.com/collabora',
        'http://collabora.internal:9980',
      ),
    ).toBe('https://im.example.com/collabora/browser/deadbeef/cool.html');

    expect(
      rewriteCollaboraActionUrl(
        'https://evil.example.com/browser/deadbeef/cool.html',
        'https://im.example.com/collabora',
        'http://collabora.internal:9980',
      ),
    ).toBeNull();
    expect(rewriteCollaboraActionUrl('javascript:alert(1)', 'https://im.example.com/collabora')).toBeNull();
    expect(rewriteCollaboraActionUrl('http://user:pass@collabora.internal:9980/x', 'https://im.example.com/collabora')).toBeNull();
    expect(rewriteCollaboraActionUrl('http://collabora.internal:9980/collabora/../etc/passwd', 'https://im.example.com/collabora')).toBeNull();
  });

  it('skips upstream collabora/code empty-ext and missing-urlsrc actions while preserving strict XML validation', () => {
    const realShapeDiscoveryXml = `<?xml version="1.0" encoding="utf-8"?>
<wopi-discovery>
  <proof-key oldmodulus="abc" modulus="def"/>
  <net-zone name="external-https">
    <app name="Settings">
      <action ext="" name="iframe" urlsrc="http://collabora.internal:9980/browser/deadbeef/admin.html?"/>
    </app>
    <app name="Capabilities">
      <action ext="" name="getinfo" urlsrc="http://collabora.internal:9980/hosting/capabilities"/>
    </app>
    <app name="application/vnd.openxmlformats-officedocument.wordprocessingml.document">
      <action ext="" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
      <action ext=".DOCX" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?first=1"/>
      <action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?second=2"/>
      <action ext="docx" name="view" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?permission=readonly"/>
    </app>
    <app name="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">
      <action ext="xlsx" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
    </app>
    <app name="application/vnd.openxmlformats-officedocument.presentationml.presentation">
      <action ext="pptx" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
    </app>
    <app name="application/pdf">
      <action ext="pdf" name="view_comment" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
    </app>
    <app name="text/markdown">
      <action ext="md" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
    </app>
    <app name="math">
      <action name="view" default="true" ext="sxm"/>
      <action name="edit" default="true" ext="odf"/>
      <action name="edit" ext=""/>
    </app>
    <app name="application/vnd.oasis.opendocument.text">
      <action ext="" name="view" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"></action>
      <action ext="odt" name="" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?"/>
      <action ext="odt" name="edit" urlsrc=""/>
      <action ext="odt" name="edit" urlsrc="http://collabora.internal:9980/browser/deadbeef/cool.html?odt=1"/>
    </app>
  </net-zone>
</wopi-discovery>`;

    const parsed = parseCollaboraDiscoveryXml(realShapeDiscoveryXml);
    expect(parsed.get('docx')?.get('edit')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?first=1');
    expect(parsed.get('docx')?.get('view')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?permission=readonly');
    expect(parsed.get('xlsx')?.get('edit')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?');
    expect(parsed.get('pptx')?.get('edit')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?');
    expect(parsed.get('pdf')?.get('view_comment')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?');
    expect(parsed.get('md')?.get('edit')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?');
    expect(parsed.get('odt')?.get('edit')).toBe('http://collabora.internal:9980/browser/deadbeef/cool.html?odt=1');
    expect(parsed.has('')).toBe(false);
    expect(parsed.has('sxm')).toBe(false);
    expect(parsed.has('odf')).toBe(false);

    // Only skipped actions -> safely returns empty Map
    expect(parseCollaboraDiscoveryXml(`
      <wopi-discovery><net-zone>
        <app name="Settings"><action ext="" name="iframe" urlsrc="http://collabora.internal:9980/admin.html"/></app>
        <app name="math"><action ext="odf" name="edit"/></app>
      </net-zone></wopi-discovery>
    `).size).toBe(0);

    // Non-self-closing skipped <action> that is unclosed or contains nested elements must still fail closed
    expect(parseCollaboraDiscoveryXml(`
      <wopi-discovery><net-zone><app name="Settings">
        <action ext="" name="view" urlsrc="http://collabora.internal:9980/cool.html">
        <action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/>
      </app></net-zone></wopi-discovery>
    `).size).toBe(0);
    expect(parseCollaboraDiscoveryXml(`
      <wopi-discovery><net-zone><app name="Settings">
        <action ext="" name="view" urlsrc="http://collabora.internal:9980/cool.html"><extra/></action>
        <action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/>
      </app></net-zone></wopi-discovery>
    `).size).toBe(0);
    // Rejects DOCTYPE/CDATA/PI even when incomplete actions are present
    expect(parseCollaboraDiscoveryXml(`
      <!DOCTYPE foo><wopi-discovery><net-zone><app name="Settings">
        <action ext="" name="iframe" urlsrc="http://collabora.internal:9980/admin.html"/>
        <action ext="docx" name="edit" urlsrc="http://collabora.internal:9980/cool.html"/>
      </app></net-zone></wopi-discovery>
    `).size).toBe(0);
    expect(parseCollaboraDiscoveryXml(`
      <wopi-discovery><net-zone><app name="Settings">
        <?pi test?><action ext="" name="iframe" urlsrc="http://collabora.internal:9980/admin.html"/>
      </app></net-zone></wopi-discovery>
    `).size).toBe(0);
  });

  it('maps upstream Collabora view_comment PDF action to view mode and rejects HTTP 3xx redirects', async () => {
    const fetchMock = vi.fn(async (_in: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      return new Response(UPSTREAM_DISCOVERY_XML, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const env = {
      SERVER_URL: 'https://im.example.com',
      COLLABORA_PUBLIC_URL: 'https://im.example.com/collabora',
      COLLABORA_INTERNAL_URL: 'http://collabora.internal:9980',
    };

    const rEdit = await getCollaboraDiscoveryActionUrl(env, 'docx', 'edit');
    expect(rEdit).toEqual({
      status: 'ok',
      actionUrl: 'https://im.example.com/collabora/browser/deadbeef/cool.html',
      resolvedMode: 'edit',
    });

    // Upstream PDF advertises name="view_comment" -> resolves cleanly to view mode
    const rPdfEdit = await getCollaboraDiscoveryActionUrl(env, 'pdf', 'edit');
    expect(rPdfEdit).toEqual({
      status: 'ok',
      actionUrl: 'https://im.example.com/collabora/browser/deadbeef/cool.html',
      resolvedMode: 'view',
    });
    const rPdfView = await getCollaboraDiscoveryActionUrl(env, 'pdf', 'view');
    expect(rPdfView).toEqual({
      status: 'ok',
      actionUrl: 'https://im.example.com/collabora/browser/deadbeef/cool.html',
      resolvedMode: 'view',
    });

    clearCollaboraDiscoveryCache();
    vi.stubGlobal('fetch', vi.fn(async (_in: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      return new Response('', { status: 302, headers: { Location: 'https://evil.example.com/discovery' } });
    }));
    expect(await getCollaboraDiscoveryActionUrl(env, 'docx', 'edit')).toEqual({ status: 'unavailable' });
  });

  it('enforces MS WOPI lock rules including 0-byte empty existing file vs non-empty/unknown size unlocked 409', () => {
    let now = 10_000;
    const mgr = new WopiLockManager(30 * 60 * 1000, () => now);

    expect(mgr.getLock('f1')).toBeNull();
    expect(mgr.checkPutLock('f1', '', 128)).toEqual({ ok: false, currentLock: '' });
    expect(mgr.checkPutLock('f1', '', null)).toEqual({ ok: false, currentLock: '' });
    expect(mgr.checkPutLock('f1', '', 0)).toEqual({ ok: true });

    expect(mgr.lock('f1', 'lock-A')).toEqual({ ok: true });
    expect(mgr.checkPutLock('f1', '', 0)).toEqual({ ok: false, currentLock: 'lock-A' });
    expect(mgr.checkPutLock('f1', 'lock-B', 128)).toEqual({ ok: false, currentLock: 'lock-A' });
    expect(mgr.checkPutLock('f1', 'lock-A', 128)).toEqual({ ok: true });

    now += 31 * 60 * 1000;
    expect(mgr.getLock('f1')).toBeNull();
    expect(mgr.checkPutLock('f1', '', 0)).toEqual({ ok: true });
    expect(mgr.checkPutLock('f1', '', 64)).toEqual({ ok: false, currentLock: '' });
  });

  it('derives distinct WOPI secret from JWT_SIGNING_KEY when COLLABORA_WOPI_SECRET is unset', () => {
    const explicit = resolveCollaboraWopiSecret({ JWT_SIGNING_KEY: JWT_KEY, COLLABORA_WOPI_SECRET: EXPLICIT_WOPI_SECRET });
    expect(explicit).toBe(EXPLICIT_WOPI_SECRET);
    const derived = resolveCollaboraWopiSecret({ JWT_SIGNING_KEY: JWT_KEY });
    expect(derived).not.toBe(JWT_KEY);
    expect(derived.length).toBeGreaterThanOrEqual(32);
  });
});

describe('Collabora WOPI routes & dual-engine security/rework counterexamples', () => {
  let tmpStorageDir: string;

  beforeEach(() => {
    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-wopi-test-'));
    clearCollaboraDiscoveryCache();
    wopiLockManager.clear();
    resetOnlyOfficeDocumentKeyCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearCollaboraDiscoveryCache();
    wopiLockManager.clear();
    resetOnlyOfficeDocumentKeyCacheForTests();
    fs.rmSync(tmpStorageDir, { recursive: true, force: true });
  });

  const bearer = (userId: string, sva = 0) =>
    `Bearer ${signJwt({ sub: userId, role: 'member', sva }, JWT_KEY, 3600)}`;

  it('emits dynamic CSP frame-src only when COLLABORA_PUBLIC_URL has an external origin', async () => {
    const { db } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);
    const webDistDir = path.join(tmpStorageDir, 'web-dist');
    fs.mkdirSync(webDistDir, { recursive: true });
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!DOCTYPE html><html><body>mock</body></html>', 'utf8');

    const sameOriginApp = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage, webDistDir });
    const sameRes = await sameOriginApp.request('/');
    const sameCsp = sameRes.headers.get('Content-Security-Policy') ?? '';
    expect(sameCsp).toContain("default-src 'self'");
    expect(sameCsp).not.toContain('frame-src');

    const externalOriginApp = buildApp(
      makeEnv(db, tmpStorageDir, { COLLABORA_PUBLIC_URL: 'https://collabora.cdn.example.com/subpath' }),
      { cloudDocStorage: storage, webDistDir },
    );
    const extRes = await externalOriginApp.request('/');
    const extCsp = extRes.headers.get('Content-Security-Policy') ?? '';
    expect(extCsp).toContain("frame-src 'self' https://collabora.cdn.example.com");
  });

  it('separates public vs private WOPI ingress for Cloud Doc + Server File allowDownload=false even under spoofed headers', async () => {
    const { db, docs, cloudShares, docShares } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);

    const doc1Bytes = Buffer.from('PK\x03\x04cloud-secret-docx');
    const doc1Key = 'owner-1/cdoc_priv_v1';
    const w = await storage.write(doc1Key, doc1Bytes);
    docs.set('cdoc_priv', {
      id: 'cdoc_priv',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Confidential.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: w.sizeBytes,
      content_sha256: w.sha256,
      storage_key: doc1Key,
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: '',
      ai_summary_source: 'auto',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });
    cloudShares.set('cs_bob', {
      id: 'cs_bob',
      target_kind: 'doc',
      target_id: 'cdoc_priv',
      share_mode: 'user',
      target_user_id: 'user-bob',
      target_team_id: null,
      role: 'editor',
      allow_download: false,
      revoked_at: null,
    });

    docShares.set('ds_bob', {
      id: 'ds_bob',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/secret.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: 'Bob',
      role: 'editor',
      allow_download: false,
      expires_at: null,
      revoked_at: null,
      redeemed_by_user_id: null,
    });

    const daemonBytes = Buffer.from('PK\x03\x04server-secret-docx');
    const daemonWs = new EventEmitter();
    const fakeBridge = {
      daemonWs,
      sendToDaemon: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as { type: string; requestId: string; statOnly?: boolean };
        queueMicrotask(() => {
          daemonWs.emit('message', JSON.stringify({
            type: 'fs.read_response',
            requestId: msg.requestId,
            status: 'ok',
            ...(msg.statOnly ? {} : { content: daemonBytes.toString('base64'), encoding: 'base64' }),
            size: daemonBytes.length,
            mtime: 1700000000000,
          }));
        });
      }),
      sendFileTransferRequest: vi.fn(),
      isDaemonConnected: () => true,
      hasDaemonCapability: (cap: string) => cap === FS_CONDITIONAL_WRITE_CAPABILITY_V1,
    };
    vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('/hosting/discovery')) {
        return new Response(UPSTREAM_DISCOVERY_XML, { status: 200 });
      }
      if (u.includes('/cool/convert-to/')) {
        expect(init?.redirect).toBe('error');
        return new Response(Buffer.from('%PDF-1.7-converted'), { status: 200 });
      }
      return new Response('unexpected', { status: 404 });
    }));

    const env = makeEnv(db, tmpStorageDir);
    const publicApp = buildApp(env, { cloudDocStorage: storage });
    const internalWopiApp = buildInternalWopiApp(env, { cloudDocStorage: storage });

    // No-download editor on Cloud Doc + Server File
    const cdCfg = await (await publicApp.request('/api/cloud-docs/cdoc_priv/onlyoffice/config?mode=edit', {
      headers: { Authorization: bearer('user-bob') },
    })).json() as { wopiAccessToken: string; fileUrl?: string; allowDownload: boolean };
    expect(cdCfg.allowDownload).toBe(false);
    expect(cdCfg.fileUrl).toBeUndefined();

    const srvCfg = await (await publicApp.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/secret.docx')}&mode=edit`,
      { headers: { Authorization: bearer('user-bob') } },
    )).json() as { wopiAccessToken: string; wopiSrc: string; fileUrl?: string; allowDownload: boolean };
    expect(srvCfg.allowDownload).toBe(false);
    expect(srvCfg.fileUrl).toBeUndefined();
    const srvFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(srvCfg.wopiSrc)![1]!);

    // Public ingress rejects GetFile even when caller spoofs internal Host & loopback X-Forwarded-For
    const spoofHeaders = {
      Host: '127.0.0.1:19139',
      'X-Forwarded-For': '127.0.0.1',
      'X-Original-Host': 'server:19139',
    };
    const pubCdGet = await publicApp.request(
      `/api/wopi/files/cd_cdoc_priv/contents?access_token=${encodeURIComponent(cdCfg.wopiAccessToken)}`,
      { headers: spoofHeaders },
    );
    expect(pubCdGet.status).toBe(403);

    const pubSrvGet = await publicApp.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(srvCfg.wopiAccessToken)}`,
      { headers: spoofHeaders },
    );
    expect(pubSrvGet.status).toBe(403);

    // Private internal WOPI ingress permits GetFile for both Cloud Doc and Server File
    const privCdGet = await internalWopiApp.request(
      `/api/wopi/files/cd_cdoc_priv/contents?access_token=${encodeURIComponent(cdCfg.wopiAccessToken)}`,
    );
    expect(privCdGet.status).toBe(200);
    expect(Buffer.from(await privCdGet.arrayBuffer()).equals(doc1Bytes)).toBe(true);

    const privSrvGet = await internalWopiApp.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(srvCfg.wopiAccessToken)}`,
    );
    expect(privSrvGet.status).toBe(200);
    expect(Buffer.from(await privSrvGet.arrayBuffer()).equals(daemonBytes)).toBe(true);

    // No-download editor calling /onlyoffice/convert without save=true MUST get 403 (never return bytesBase64!)
    const editorExportDenied = await publicApp.request('/api/server/srv-1/onlyoffice/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/work/secret.docx', targetType: 'pdf' }),
    });
    expect(editorExportDenied.status).toBe(403);
    expect((await editorExportDenied.json()).error).toBe(CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN);

    // Editor on single-file share /work/secret.docx cannot write out-of-scope /work/secret.pdf -> 403
    const singleFileOutOfRootSave = await publicApp.request('/api/server/srv-1/onlyoffice/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/work/secret.docx', targetType: 'pdf', save: true }),
    });
    expect(singleFileOutOfRootSave.status).toBe(403);

    // Folder share /work editor calling convert with save=true writes back inside allowedRoot without returning bytesBase64
    docShares.get('ds_bob')!.target_kind = 'folder';
    docShares.get('ds_bob')!.target_path = '/work';
    fakeBridge.sendToDaemon.mockImplementation((raw: string) => {
      const msg = JSON.parse(raw) as { type: string; requestId: string; statOnly?: boolean };
      queueMicrotask(() => {
        if (msg.type === 'fs.read') {
          daemonWs.emit('message', JSON.stringify({
            type: 'fs.read_response',
            requestId: msg.requestId,
            status: 'ok',
            ...(msg.statOnly ? {} : { content: daemonBytes.toString('base64'), encoding: 'base64' }),
            size: daemonBytes.length,
            mtime: 1700000000000,
          }));
        } else {
          daemonWs.emit('message', JSON.stringify({
            type: `${msg.type}_response`,
            requestId: msg.requestId,
            status: 'ok',
            mtime: 1700000005000,
          }));
        }
      });
    });
    fakeBridge.sendFileTransferRequest.mockResolvedValue({ type: 'file.upload_response', status: 'ok' });

    const editorSaveOk = await publicApp.request('/api/server/srv-1/onlyoffice/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/work/secret.docx', targetType: 'pdf', save: true }),
    });
    expect(editorSaveOk.status).toBe(200);
    const saveJson = await editorSaveOk.json() as Record<string, unknown>;
    expect(saveJson.bytesBase64).toBeUndefined();
    expect(saveJson.fileName).toBe('secret.pdf');

    // Viewer with allowDownload=true still cannot save=true
    docShares.get('ds_bob')!.role = 'viewer';
    docShares.get('ds_bob')!.allow_download = true;
    const viewerSaveDenied = await publicApp.request('/api/server/srv-1/onlyoffice/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/work/secret.docx', targetType: 'pdf', save: true }),
    });
    expect(viewerSaveDenied.status).toBe(403);
  });

  it('re-checks live auth inside queued lock ops + PutFile stat/commit critical sections (zero lock/file mutation after revoke)', async () => {
    const { db, docs, cloudShares, docShares } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);

    const docKey = 'owner-1/cdoc_race_v1';
    const docBytes = Buffer.from('PK\x03\x04initial');
    const w = await storage.write(docKey, docBytes);
    docs.set('cdoc_race', {
      id: 'cdoc_race',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Race.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: w.sizeBytes,
      content_sha256: w.sha256,
      storage_key: docKey,
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: '',
      ai_summary_source: 'auto',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });
    cloudShares.set('cs_race', {
      id: 'cs_race',
      target_kind: 'doc',
      target_id: 'cdoc_race',
      share_mode: 'user',
      target_user_id: 'user-bob',
      target_team_id: null,
      role: 'editor',
      allow_download: true,
      revoked_at: null,
    });
    docShares.set('ds_race', {
      id: 'ds_race',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/race.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: 'Bob',
      role: 'editor',
      allow_download: true,
      expires_at: null,
      revoked_at: null,
      redeemed_by_user_id: null,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));

    let releaseStatHold!: () => void;
    const statHold = new Promise<void>((resolve) => {
      releaseStatHold = resolve;
    });
    const daemonWs = new EventEmitter();
    const fakeBridge = {
      daemonWs,
      sendToDaemon: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as { type: string; requestId: string; statOnly?: boolean };
        if (msg.type === 'fs.read' && msg.statOnly) {
          void statHold.then(() => {
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              size: 10,
              mtime: 1700000000000,
            }));
          });
        } else if (msg.type === 'fs.read') {
          queueMicrotask(() => {
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              content: Buffer.from('PK\x03\x04race').toString('base64'),
              encoding: 'base64',
              size: 8,
              mtime: 1700000000000,
            }));
          });
        } else {
          queueMicrotask(() => {
            daemonWs.emit('message', JSON.stringify({
              type: `${msg.type}_response`,
              requestId: msg.requestId,
              status: 'ok',
            }));
          });
        }
      }),
      sendFileTransferRequest: vi.fn(async () => ({ type: 'file.upload_response', status: 'ok' })),
      isDaemonConnected: () => true,
      hasDaemonCapability: (cap: string) => cap === FS_CONDITIONAL_WRITE_CAPABILITY_V1,
    };
    vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);

    const app = buildInternalWopiApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });
    const cfgApp = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });

    const bobCloudCfg = await (await cfgApp.request('/api/cloud-docs/cdoc_race/onlyoffice/config?mode=edit', {
      headers: { Authorization: bearer('user-bob') },
    })).json() as { wopiAccessToken: string };
    const bobSrvCfg = await (await cfgApp.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/race.docx')}&mode=edit`,
      { headers: { Authorization: bearer('user-bob') } },
    )).json() as { wopiAccessToken: string; wopiSrc: string };
    const srvFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(bobSrvCfg.wopiSrc)![1]!);

    // 1. Queued LOCK waiting on critical section when share is revoked -> must 403 and NEVER set lock
    let releaseQueueHold!: () => void;
    const queueBusy = wopiLockManager.withLockCriticalSection('cd_cdoc_race', async () => {
      await new Promise<void>((resolve) => {
        releaseQueueHold = resolve;
      });
    });
    const queuedLockPromise = app.request(
      `/api/wopi/files/cd_cdoc_race?access_token=${encodeURIComponent(bobCloudCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'revoked-lock' } },
    );
    await new Promise((r) => setTimeout(r, 15));
    cloudShares.get('cs_race')!.revoked_at = Date.now();
    releaseQueueHold();
    await queueBusy;
    const queuedLockRes = await queuedLockPromise;
    expect(queuedLockRes.status).toBe(403);
    expect(wopiLockManager.getLock('cd_cdoc_race')).toBeNull();

    // 2. Cloud Doc PutFile suspended during storage.stat while share revoked -> 403, doc untouched
    cloudShares.get('cs_race')!.revoked_at = null;
    wopiLockManager.lock('cd_cdoc_race', 'cd-lock');
    let releaseCloudStat!: () => void;
    const cloudStatHold = new Promise<void>((resolve) => { releaseCloudStat = resolve; });
    const origStat = storage.stat.bind(storage);
    vi.spyOn(storage, 'stat').mockImplementationOnce(async (key: string) => {
      await cloudStatHold;
      return origStat(key);
    });
    const cloudPutPromise = app.request(
      `/api/wopi/files/cd_cdoc_race/contents?access_token=${encodeURIComponent(bobCloudCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'cd-lock' }, body: Buffer.from('should-fail') },
    );
    await new Promise((r) => setTimeout(r, 15));
    cloudShares.get('cs_race')!.revoked_at = Date.now();
    releaseCloudStat();
    const cloudPutRes = await cloudPutPromise;
    expect(cloudPutRes.status).toBe(403);
    expect(docs.get('cdoc_race')!.doc_version).toBe(1);
    expect((await storage.read(docKey)).equals(docBytes)).toBe(true);

    // 3. Server File PutFile suspended during daemon stat while share revoked -> 403, never uploads/renames
    wopiLockManager.lock(srvFileId, 'srv-lock');
    const srvPutPromise = app.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(bobSrvCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'srv-lock' }, body: Buffer.from('srv-fail') },
    );
    await new Promise((r) => setTimeout(r, 15));
    docShares.get('ds_race')!.revoked_at = Date.now();
    releaseStatHold();
    const srvPutRes = await srvPutPromise;
    expect(srvPutRes.status).toBe(403);
    expect(fakeBridge.sendFileTransferRequest).not.toHaveBeenCalled();
  });

  it('requires X-WOPI-Override: PUT, permits unlocked write ONLY on real existing 0-byte files, and maps missing/deleted targets to 404', async () => {
    const { db, docs } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);

    const emptyKey = 'owner-1/cdoc_empty_v1';
    const emptyWrite = await storage.write(emptyKey, Buffer.alloc(0));
    docs.set('cdoc_empty', {
      id: 'cdoc_empty',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Empty.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: emptyWrite.sizeBytes,
      content_sha256: emptyWrite.sha256,
      storage_key: emptyKey,
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: '',
      ai_summary_source: 'auto',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));

    let serverFileExists = true;
    let serverFileBytes = Buffer.alloc(0);
    const daemonWs = new EventEmitter();
    const fakeBridge = {
      daemonWs,
      sendToDaemon: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as { type: string; requestId: string; statOnly?: boolean };
        queueMicrotask(() => {
          if (msg.type === 'fs.read') {
            if (!serverFileExists) {
              daemonWs.emit('message', JSON.stringify({
                type: 'fs.read_response',
                requestId: msg.requestId,
                status: 'error',
                error: 'ENOENT',
              }));
              return;
            }
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              ...(msg.statOnly ? {} : { content: serverFileBytes.toString('base64'), encoding: 'base64' }),
              size: serverFileBytes.length,
              mtime: 1700000001000,
            }));
          } else {
            daemonWs.emit('message', JSON.stringify({
              type: `${msg.type}_response`,
              requestId: msg.requestId,
              status: 'ok',
              mtime: 1700000002000,
            }));
          }
        });
      }),
      sendFileTransferRequest: vi.fn(async (_id: string, payload: { content?: string }) => {
        if (payload.content) {
          serverFileBytes = Buffer.from(payload.content, 'base64');
        }
        return { type: 'file.upload_response', status: 'ok' };
      }),
      isDaemonConnected: () => true,
      hasDaemonCapability: (cap: string) => cap === FS_CONDITIONAL_WRITE_CAPABILITY_V1,
    };
    vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);

    const app = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });

    const cdCfg = await (await app.request('/api/cloud-docs/cdoc_empty/onlyoffice/config?mode=edit', {
      headers: { Authorization: bearer('owner-1') },
    })).json() as { wopiAccessToken: string };

    // Missing X-WOPI-Override: PUT MUST be rejected with 400
    const noHeaderPut = await app.request(
      `/api/wopi/files/cd_cdoc_empty/contents?access_token=${encodeURIComponent(cdCfg.wopiAccessToken)}`,
      { method: 'POST', body: Buffer.from('missing-override') },
    );
    expect(noHeaderPut.status).toBe(400);

    // Real existing 0-byte Cloud Doc permits first unlocked PutFile
    const firstEmptyPut = await app.request(
      `/api/wopi/files/cd_cdoc_empty/contents?access_token=${encodeURIComponent(cdCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT' }, body: Buffer.from('PK\x03\x04v2-first') },
    );
    expect(firstEmptyPut.status).toBe(200);
    expect(docs.get('cdoc_empty')!.doc_version).toBe(2);

    // Now non-empty & unlocked -> rejects with 409
    const secondUnlockedPut = await app.request(
      `/api/wopi/files/cd_cdoc_empty/contents?access_token=${encodeURIComponent(cdCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT' }, body: Buffer.from('overwrite') },
    );
    expect(secondUnlockedPut.status).toBe(409);

    // Real existing 0-byte Server File permits unlocked first PutFile
    const srvCfg = await (await app.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/empty.docx')}&mode=edit`,
      { headers: { Authorization: bearer('owner-1') } },
    )).json() as { wopiAccessToken: string; wopiSrc: string };
    const srvFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(srvCfg.wopiSrc)![1]!);

    const srvEmptyPut = await app.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(srvCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT' }, body: Buffer.from('PK\x03\x04srv-first') },
    );
    expect(srvEmptyPut.status).toBe(200);
    expect(srvEmptyPut.headers.get('X-WOPI-ItemVersion')).toBe(`1700000002000:${Buffer.from('PK\x03\x04srv-first').length}`);

    // Subsequent Server File deleted target (ENOENT) MUST return 404 (not recreate 0-byte file!)
    serverFileExists = false;
    fakeBridge.sendFileTransferRequest.mockClear();
    const deletedPut = await app.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(srvCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT' }, body: Buffer.from('recreate') },
    );
    expect(deletedPut.status).toBe(404);
    expect(fakeBridge.sendFileTransferRequest).not.toHaveBeenCalled();

    // Missing Cloud Doc blob also returns 404 on PutFile
    await storage.delete(docs.get('cdoc_empty')!.storage_key);
    const missingBlobPut = await app.request(
      `/api/wopi/files/cd_cdoc_empty/contents?access_token=${encodeURIComponent(cdCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'PUT' }, body: Buffer.from('recreate') },
    );
    expect(missingBlobPut.status).toBe(404);
  });

  it('streams >16 MiB (20 MiB) & 50 MiB server files via staged HTTP relay cleanly, aborts 50 MiB+1, opens upstream PDF view_comment, and keeps ItemVersion consistent', async () => {
    const { db, docShares } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);
    const daemonFilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-wopi-daemon-files-'));

    let httpServer: ReturnType<typeof serve> | null = null;
    try {
      // Create real 20 MiB (>16 MiB WS limit!), 50 MiB exact, and 50 MiB + 1 byte sparse/real files on disk
      const file20 = path.join(daemonFilesDir, 'twenty.docx');
      const size20 = 20 * 1024 * 1024;
      const fd20 = fs.openSync(file20, 'w');
      fs.ftruncateSync(fd20, size20);
      fs.writeSync(fd20, Buffer.from('20MB-HEADER'), 0, 11, 0);
      fs.writeSync(fd20, Buffer.from('20MB-TAIL'), 0, 9, size20 - 9);
      fs.closeSync(fd20);

      const file50 = path.join(daemonFilesDir, 'fifty.docx');
      const fd50 = fs.openSync(file50, 'w');
      fs.ftruncateSync(fd50, CLOUD_DOCS_MAX_UPLOAD_BYTES);
      fs.closeSync(fd50);

      const fileOver = path.join(daemonFilesDir, 'over.docx');
      const fdOver = fs.openSync(fileOver, 'w');
      fs.ftruncateSync(fdOver, CLOUD_DOCS_MAX_UPLOAD_BYTES + 1);
      fs.closeSync(fdOver);

      const handle20 = createProjectFileHandleFromValidatedPath(file20 as never, 'twenty.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size20);
      const handle50 = createProjectFileHandleFromValidatedPath(file50 as never, 'fifty.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', CLOUD_DOCS_MAX_UPLOAD_BYTES);
      const handleOver = createProjectFileHandleFromValidatedPath(fileOver as never, 'over.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', CLOUD_DOCS_MAX_UPLOAD_BYTES + 1);

      // Build real HTTP app for /api/server/:id/download-staged/:downloadId + /api/wopi
      const envBase = makeEnv(db, tmpStorageDir);
      const app = buildApp(envBase, { cloudDocStorage: storage });
      const addr = await new Promise<{ port: number }>((resolveListen) => {
        httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
          resolveListen(info);
        });
      });
      const realServerUrl = `http://127.0.0.1:${addr.port}`;
      envBase.SERVER_URL = realServerUrl;

      let forceStreamStatMismatch = false;
      const daemonWs = new EventEmitter();
      let currentMtime = 1700000100000;
      let currentSmallBytes = Buffer.from('PK\x03\x04v1-small');

      const mapDiskPath = (p: string) => {
        if (p === '/work/twenty.docx') return { disk: file20, handle: handle20, size: size20 };
        if (p === '/work/fifty.docx') return { disk: file50, handle: handle50, size: CLOUD_DOCS_MAX_UPLOAD_BYTES };
        if (p === '/work/over.docx') return { disk: fileOver, handle: handleOver, size: CLOUD_DOCS_MAX_UPLOAD_BYTES + 1 };
        return null;
      };

      const fakeBridge = {
        daemonWs,
        sendToDaemon: vi.fn((raw: string) => {
          const msg = JSON.parse(raw) as { type: string; requestId: string; path: string; statOnly?: boolean; maxBytes?: number };
          queueMicrotask(() => {
            if (msg.type === 'fs.read') {
              const mapped = mapDiskPath(msg.path);
              const size = mapped ? (forceStreamStatMismatch ? CLOUD_DOCS_MAX_UPLOAD_BYTES : mapped.size) : currentSmallBytes.length;
              if (typeof msg.maxBytes === 'number' && size > msg.maxBytes) {
                daemonWs.emit('message', JSON.stringify({
                  type: 'fs.read_response',
                  requestId: msg.requestId,
                  status: 'error',
                  error: 'file_too_large',
                  size,
                }));
                return;
              }
              if (mapped) {
                daemonWs.emit('message', JSON.stringify({
                  type: 'fs.read_response',
                  requestId: msg.requestId,
                  status: 'ok',
                  ...(msg.statOnly ? {} : { downloadId: mapped.handle.id }),
                  size,
                  mtime: 1700000000000,
                }));
              } else {
                daemonWs.emit('message', JSON.stringify({
                  type: 'fs.read_response',
                  requestId: msg.requestId,
                  status: 'ok',
                  ...(msg.statOnly ? {} : { content: currentSmallBytes.toString('base64'), encoding: 'base64' }),
                  size: currentSmallBytes.length,
                  mtime: currentMtime,
                }));
              }
            } else if (msg.type === 'fs.rename') {
              currentMtime = 1700000222000;
              daemonWs.emit('message', JSON.stringify({
                type: 'fs.rename_response',
                requestId: msg.requestId,
                status: 'ok',
                mtime: currentMtime,
              }));
            } else {
              daemonWs.emit('message', JSON.stringify({
                type: `${msg.type}_response`,
                requestId: msg.requestId,
                status: 'ok',
              }));
            }
          });
        }),
        sendFileTransferRequest: vi.fn((_reqId: string, payload: Record<string, unknown>) => {
          if (payload.type === 'file.download_stream') {
            return new Promise((resolve) => {
              const daemonLink = {
                send: (msg: Record<string, unknown>) => {
                  if (msg.type === 'file.download_error' || msg.type === 'file.download_done') {
                    resolve(msg);
                  }
                },
              };
              void handleFileDownloadStream(payload, daemonLink);
            });
          }
          if (payload.type === 'file.upload' && typeof payload.content === 'string') {
            currentSmallBytes = Buffer.from(payload.content, 'base64');
            return Promise.resolve({ type: 'file.upload_response', status: 'ok' });
          }
          return Promise.resolve({ type: 'file.upload_response', status: 'ok' });
        }),
        isDaemonConnected: () => true,
        hasDaemonCapability: (cap: string) => cap === FS_CONDITIONAL_WRITE_CAPABILITY_V1,
      };
      vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
      vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);

      const originalFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.includes('/hosting/discovery')) {
          return Promise.resolve(new Response(UPSTREAM_DISCOVERY_XML, { status: 200 }));
        }
        return originalFetch(input, init);
      }));

      // Allow Bob on /work/*
      docShares.set('ds_all', {
        id: 'ds_all',
        server_id: 'srv-1',
        target_kind: 'folder',
        target_path: '/work',
        share_mode: 'user',
        target_user_id: 'user-bob',
        participant_label: 'Bob',
        role: 'editor',
        allow_download: true,
        expires_at: null,
        revoked_at: null,
        redeemed_by_user_id: null,
      });

      // 1. Real 20 MiB (>16 MiB WS cap) file streams end-to-end via staged HTTP relay
      const cfg20 = await (await fetch(`${realServerUrl}/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/twenty.docx')}&mode=edit`, {
        headers: { Authorization: bearer('owner-1') },
      })).json() as { wopiSrc: string; wopiAccessToken: string };
      const f20Id = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(cfg20.wopiSrc)![1]!);
      const get20 = await fetch(`${realServerUrl}/api/wopi/files/${f20Id}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfg20.wopiAccessToken)}`);
      expect(get20.status).toBe(200);
      const buf20 = Buffer.from(await get20.arrayBuffer());
      expect(buf20.length).toBe(size20);
      expect(buf20.subarray(0, 11).toString()).toBe('20MB-HEADER');
      expect(buf20.subarray(size20 - 9).toString()).toBe('20MB-TAIL');

      // 2. Exact 50 MiB boundary succeeds in CheckFileInfo & streaming GetFile
      const cfg50 = await (await fetch(`${realServerUrl}/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/fifty.docx')}&mode=edit`, {
        headers: { Authorization: bearer('owner-1') },
      })).json() as { wopiSrc: string; wopiAccessToken: string };
      const f50Id = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(cfg50.wopiSrc)![1]!);
      expect((await fetch(`${realServerUrl}/api/wopi/files/${f50Id}?serverId=srv-1&access_token=${encodeURIComponent(cfg50.wopiAccessToken)}`)).status).toBe(200);
      const get50 = await fetch(`${realServerUrl}/api/wopi/files/${f50Id}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfg50.wopiAccessToken)}`);
      expect(get50.status).toBe(200);
      expect((await get50.arrayBuffer()).byteLength).toBe(CLOUD_DOCS_MAX_UPLOAD_BYTES);

      // 3. 50 MiB + 1 byte rejected at CheckFileInfo AND aborted cleanly during streaming GetFile even if fs.read stat initially saw 50 MiB
      const cfgOver = await (await fetch(`${realServerUrl}/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/over.docx')}&mode=edit`, {
        headers: { Authorization: bearer('owner-1') },
      })).json() as { wopiSrc: string; wopiAccessToken: string };
      const fOverId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(cfgOver.wopiSrc)![1]!);
      expect((await fetch(`${realServerUrl}/api/wopi/files/${fOverId}?serverId=srv-1&access_token=${encodeURIComponent(cfgOver.wopiAccessToken)}`)).status).toBe(413);

      forceStreamStatMismatch = true;
      const getOver = await fetch(`${realServerUrl}/api/wopi/files/${fOverId}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfgOver.wopiAccessToken)}`);
      expect(getOver.status).toBe(413);
      forceStreamStatMismatch = false;

      // 4. Upstream PDF view_comment opens cleanly in Server Files as view mode
      const cdPdfRes = await app.request(
        `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/manual.pdf')}&mode=edit`,
        { headers: { Authorization: bearer('owner-1') } },
      );
      expect(cdPdfRes.status).toBe(200);
      expect(await cdPdfRes.json()).toMatchObject({ enabled: true, engine: 'collabora', mode: 'view' });

      // 5. Binary Server File PutFile -> CheckFileInfo -> GetFile X-WOPI-ItemVersion consistency
      const cfgSmall = await (await fetch(`${realServerUrl}/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/small.xlsx')}&mode=edit`, {
        headers: { Authorization: bearer('owner-1') },
      })).json() as { wopiSrc: string; wopiAccessToken: string };
      const fSmallId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(cfgSmall.wopiSrc)![1]!);
      await fetch(`${realServerUrl}/api/wopi/files/${fSmallId}?serverId=srv-1&access_token=${encodeURIComponent(cfgSmall.wopiAccessToken)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'ver-lock' },
      });
      const v2Payload = Buffer.from('PK\x03\x04v2-consistent');
      const putSmall = await fetch(`${realServerUrl}/api/wopi/files/${fSmallId}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfgSmall.wopiAccessToken)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'ver-lock' },
        body: v2Payload,
      });
      expect(putSmall.status).toBe(200);
      const putVersion = putSmall.headers.get('X-WOPI-ItemVersion');
      expect(putVersion).toBe(`1700000222000:${v2Payload.length}`);

      const infoAfter = await (await fetch(`${realServerUrl}/api/wopi/files/${fSmallId}?serverId=srv-1&access_token=${encodeURIComponent(cfgSmall.wopiAccessToken)}`)).json() as { Version: string };
      expect(infoAfter.Version).toBe(putVersion);

      const getAfter = await fetch(`${realServerUrl}/api/wopi/files/${fSmallId}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfgSmall.wopiAccessToken)}`);
      expect(getAfter.headers.get('X-WOPI-ItemVersion')).toBe(putVersion);
    } finally {
      if (httpServer) {
        await new Promise<void>((resolveClose) => httpServer!.close(() => resolveClose()));
      }
      fs.rmSync(daemonFilesDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('opens upstream view_comment PDF in Cloud Docs config endpoint', async () => {
    const { db, docs } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);
    const pdfWrite = await storage.write('owner-1/cdoc_pdf_v1', Buffer.from('%PDF-1.4'));
    docs.set('cdoc_pdf', {
      id: 'cdoc_pdf',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Spec.pdf',
      ext: '.pdf',
      mime_type: 'application/pdf',
      size_bytes: pdfWrite.sizeBytes,
      content_sha256: pdfWrite.sha256,
      storage_key: 'owner-1/cdoc_pdf_v1',
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: '',
      ai_summary_source: 'auto',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));

    const app = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });
    const res = await app.request('/api/cloud-docs/cdoc_pdf/onlyoffice/config?mode=edit', {
      headers: { Authorization: bearer('owner-1') },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: true, engine: 'collabora', mode: 'view' });
  });

  it('closes upgraded daemon WebSocket connections cleanly and drains HTTP listeners within bounded shutdown before db.close()', async () => {
    const wss = new WebSocketServer({ noServer: true });
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const wopiHttpServer = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('wopi-ok');
    });
    httpServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => wopiHttpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    const client = new WebSocket(`ws://127.0.0.1:${addr.port}/api/server/cli/ws`);
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    expect(wss.clients.size).toBe(1);

    const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    let dbClosed = false;
    const t0 = Date.now();
    await closeHttpServersWithBoundedDrain({
      httpServer,
      wopiHttpServer,
      wss,
      drainTimeoutMs: 1500,
    });
    dbClosed = true;
    const elapsed = Date.now() - t0;

    await clientClosed;
    expect(dbClosed).toBe(true);
    expect(elapsed).toBeLessThan(1000);
  });

  it('rejects invalid COLLABORA_WOPI_INTERNAL_PORT or conflicts with public PORT in resolveInternalWopiListenConfig', () => {
    expect(() => resolveInternalWopiListenConfig({
      OFFICE_ENGINE: 'collabora',
      COLLABORA_ENABLED: 'true',
      COLLABORA_WOPI_INTERNAL_PORT: 'abc',
    }, 19138, '0.0.0.0')).toThrow(/Invalid COLLABORA_WOPI_INTERNAL_PORT/);

    expect(() => resolveInternalWopiListenConfig({
      OFFICE_ENGINE: 'collabora',
      COLLABORA_ENABLED: 'true',
      COLLABORA_WOPI_INTERNAL_PORT: '0',
    }, 19138, '0.0.0.0')).toThrow(/Invalid COLLABORA_WOPI_INTERNAL_PORT/);

    expect(() => resolveInternalWopiListenConfig({
      OFFICE_ENGINE: 'collabora',
      COLLABORA_ENABLED: 'true',
      COLLABORA_WOPI_INTERNAL_PORT: '70000',
    }, 19138, '0.0.0.0')).toThrow(/Invalid COLLABORA_WOPI_INTERNAL_PORT/);

    expect(() => resolveInternalWopiListenConfig({
      OFFICE_ENGINE: 'collabora',
      COLLABORA_ENABLED: 'true',
      COLLABORA_WOPI_INTERNAL_PORT: '19138',
    }, 19138, '0.0.0.0')).toThrow(/conflicts with public server port/);

    expect(resolveInternalWopiListenConfig({
      OFFICE_ENGINE: 'collabora',
      COLLABORA_ENABLED: 'true',
      COLLABORA_WOPI_INTERNAL_PORT: '19250',
      COLLABORA_WOPI_INTERNAL_HOST: '127.0.0.1',
    }, 19138, '0.0.0.0')).toEqual({ enabled: true, host: '127.0.0.1', port: 19250 });
  });

  it('aborts Server File WOPI overwrite with 404 (not resurrection) when target is deleted during async staging, and 409 on version conflict', async () => {
    const { db, docShares } = createWopiTestDb();
    docShares.set('ds_race_srv', {
      id: 'ds_race_srv',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/race.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: null,
      role: 'editor',
      allow_download: true,
      revoked_at: null,
      expires_at: null,
      redeemed_by_user_id: null,
    });

    let targetExists = true;
    let targetMtime = 1700000000000;
    let targetSize = 12;
    let targetIno = 101;
    const deletedStagePaths: string[] = [];
    let releaseUpload!: () => void;
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((r) => { uploadStarted = r; });

    const daemonWs = new EventEmitter();
    const fakeBridge = {
      daemonWs,
      sendToDaemon: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'fs.read' && msg.statOnly === true) {
          queueMicrotask(() => {
            if (!targetExists) {
              daemonWs.emit('message', JSON.stringify({
                type: 'fs.read_response',
                requestId: msg.requestId,
                status: 'error',
                error: 'ENOENT',
              }));
            } else {
              daemonWs.emit('message', JSON.stringify({
                type: 'fs.read_response',
                requestId: msg.requestId,
                status: 'ok',
                size: targetSize,
                mtime: targetMtime,
                dev: 1,
                ino: targetIno,
              }));
            }
          });
        } else if (msg.type === 'fs.rename') {
          queueMicrotask(() => {
            if (msg.requireExisting === true && !targetExists) {
              daemonWs.emit('message', JSON.stringify({
                type: 'fs.rename_response',
                requestId: msg.requestId,
                status: 'error',
                error: 'ENOENT',
              }));
              return;
            }
            if (
              (typeof msg.expectedMtime === 'number' && targetMtime !== msg.expectedMtime)
              || (typeof msg.expectedSize === 'number' && targetSize !== msg.expectedSize)
              || (typeof msg.expectedIno === 'number' && targetIno !== msg.expectedIno)
            ) {
              daemonWs.emit('message', JSON.stringify({
                type: 'fs.rename_response',
                requestId: msg.requestId,
                status: 'conflict',
                mtime: targetMtime,
              }));
              return;
            }
            targetMtime += 1000;
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.rename_response',
              requestId: msg.requestId,
              status: 'ok',
              mtime: targetMtime,
            }));
          });
        } else if (msg.type === 'fs.delete') {
          deletedStagePaths.push(String(msg.path));
          queueMicrotask(() => {
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.delete_response',
              requestId: msg.requestId,
              status: 'ok',
            }));
          });
        }
      }),
      sendFileTransferRequest: vi.fn((_id: string, payload: Record<string, unknown>) => {
        if (payload.type === 'file.upload') {
          uploadStarted();
          return new Promise<Record<string, unknown>>((resolve) => {
            releaseUpload = () => resolve({ type: 'file.upload_response', status: 'ok' });
          });
        }
        return Promise.resolve({ type: 'file.upload_response', status: 'ok' });
      }),
      isDaemonConnected: () => true,
      hasDaemonCapability: (cap: string) => cap === FS_CONDITIONAL_WRITE_CAPABILITY_V1,
    };
    vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));

    const cfgApp = buildApp(makeEnv(db, tmpStorageDir));
    const wopiApp = buildInternalWopiApp(makeEnv(db, tmpStorageDir));

    const cfg = await (await cfgApp.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/race.docx')}&mode=edit`,
      { headers: { Authorization: bearer('user-bob') } },
    )).json() as { wopiSrc: string; wopiAccessToken: string };
    const srvFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(cfg.wopiSrc)![1]!);

    await wopiApp.request(
      `/api/wopi/files/${srvFileId}?serverId=srv-1&access_token=${encodeURIComponent(cfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'race-lock-1' } },
    );

    // 1. Target deleted while file.upload staging is in flight -> 404 + stage cleanup, NOT recreated
    const putDeletedPromise = wopiApp.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfg.wopiAccessToken)}`,
      {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'race-lock-1' },
        body: Buffer.from('PK\x03\x04deleted-race'),
      },
    );
    await uploadStartedPromise;
    targetExists = false;
    releaseUpload();
    const putDeletedRes = await putDeletedPromise;
    expect(putDeletedRes.status).toBe(404);
    expect(targetExists).toBe(false);
    expect(deletedStagePaths.some((p) => p.includes('/work/.oo-stage-'))).toBe(true);

    // 2. Concurrent target modification while staging is in flight -> 409 version_conflict + stage cleanup
    targetExists = true;
    const uploadStarted2 = new Promise<void>((r) => { uploadStarted = r; });
    const putConflictPromise = wopiApp.request(
      `/api/wopi/files/${srvFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(cfg.wopiAccessToken)}`,
      {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'race-lock-1' },
        body: Buffer.from('PK\x03\x04conflict-race'),
      },
    );
    await uploadStarted2;
    targetIno = 202;
    targetSize = 99;
    releaseUpload();
    const putConflictRes = await putConflictPromise;
    expect(putConflictRes.status).toBe(409);
    expect(deletedStagePaths.length).toBeGreaterThanOrEqual(2);
  });

  it('preserves baseline ONLYOFFICE Cloud Doc convert with allowDownload=false while blocking Collabora download-only export, and keeps Server File convert download independent of edit', async () => {
    const { db, docs, cloudShares, docShares } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);
    const docxWrite = await storage.write('owner-1/cdoc_conv_v1', Buffer.from('PK\x03\x04hello'));
    docs.set('cdoc_conv', {
      id: 'cdoc_conv',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Contract.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: docxWrite.sizeBytes,
      content_sha256: docxWrite.sha256,
      storage_key: 'owner-1/cdoc_conv_v1',
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: '',
      ai_summary_source: 'auto',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });
    cloudShares.set('cs_conv', {
      id: 'cs_conv',
      target_kind: 'doc',
      target_id: 'cdoc_conv',
      share_mode: 'user',
      target_user_id: 'user-bob',
      target_team_id: null,
      role: 'editor',
      allow_download: false,
      revoked_at: null,
    });
    docShares.set('ds_conv_view_dl', {
      id: 'ds_conv_view_dl',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/dl-ok.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: null,
      role: 'viewer',
      allow_download: true,
      revoked_at: null,
      expires_at: null,
      redeemed_by_user_id: null,
    });
    docShares.set('ds_conv_edit_nodl', {
      id: 'ds_conv_edit_nodl',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/dl-no.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: null,
      role: 'editor',
      allow_download: false,
      revoked_at: null,
      expires_at: null,
      redeemed_by_user_id: null,
    });

    const daemonWs = new EventEmitter();
    const fakeBridge = {
      daemonWs,
      sendToDaemon: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'fs.read' && msg.statOnly === true) {
          queueMicrotask(() => daemonWs.emit('message', JSON.stringify({
            type: 'fs.read_response', requestId: msg.requestId, status: 'ok', size: 12, mtime: 1000,
          })));
        } else if (msg.type === 'fs.read') {
          queueMicrotask(() => daemonWs.emit('message', JSON.stringify({
            type: 'fs.read_response', requestId: msg.requestId, status: 'ok',
            content: Buffer.from('PK\x03\x04srv').toString('base64'), encoding: 'base64', size: 10, mtime: 1000,
          })));
        }
      }),
      isDaemonConnected: () => true,
    };
    vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/ConvertService.ashx') || url.endsWith('/converter')) {
        return new Response(JSON.stringify({
          endConvert: true,
          percent: 100,
          fileType: 'pdf',
          fileUrl: 'http://onlyoffice.internal:8000/conv/out.pdf',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'http://onlyoffice.internal:8000/conv/out.pdf') {
        return new Response(Buffer.from('%PDF-OO-CONVERTED'), { status: 200 });
      }
      if (url.includes('/cool/convert-to/')) {
        return new Response(Buffer.from('%PDF-COLLABORA-CONVERTED'), { status: 200 });
      }
      return new Response('not_found', { status: 404 });
    }));

    // 1. ONLYOFFICE baseline: editor with allowDownload=false can still convert (saveAsNew=false)
    const ooApp = buildApp({
      ...makeEnv(db, tmpStorageDir),
      OFFICE_ENGINE: 'onlyoffice',
      ONLYOFFICE_ENABLED: 'true',
      COLLABORA_ENABLED: 'false',
      ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice.internal:8000',
      ONLYOFFICE_SECRET: 'oo-secret-32chars-minimum-length!',
    }, { cloudDocStorage: storage });
    const ooConvertRes = await ooApp.request('/api/cloud-docs/cdoc_conv/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'pdf', saveAsNew: false }),
    });
    expect(ooConvertRes.status).toBe(200);
    const ooConvertBody = await ooConvertRes.json() as { bytesBase64: string };
    expect(Buffer.from(ooConvertBody.bytesBase64, 'base64').toString()).toContain('%PDF-OO-CONVERTED');

    // 2. Collabora: same editor with allowDownload=false is blocked on saveAsNew=false
    const collabApp = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });
    const collabConvertRes = await collabApp.request('/api/cloud-docs/cdoc_conv/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'pdf', saveAsNew: false }),
    });
    expect(collabConvertRes.status).toBe(403);
    expect(await collabConvertRes.json()).toEqual({ error: CLOUD_DOC_ERROR_CODES.DOWNLOAD_FORBIDDEN });

    // 3. Server File /api/server/:id/onlyoffice/convert: viewer with allow_download=true succeeds; editor with allow_download=false is forbidden even with save=true
    const srvViewerRes = await collabApp.request('/api/server/srv-1/onlyoffice/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/work/dl-ok.docx', targetType: 'pdf', save: false }),
    });
    expect(srvViewerRes.status).toBe(200);

    const srvNoDlEditorRes = await collabApp.request('/api/server/srv-1/onlyoffice/convert', {
      method: 'POST',
      headers: { Authorization: bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/work/dl-no.docx', targetType: 'pdf', save: true }),
    });
    expect(srvNoDlEditorRes.status).toBe(403);
  });

  it('denies WOPI Server File mutations (without upload or commit) when connected daemon lacks conditional-write capability, preserves read-only, and clears capability on reconnect', async () => {
    const { db, docShares } = createWopiTestDb();
    docShares.set('ds_legacy_docx', {
      id: 'ds_legacy_docx',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/legacy.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: null,
      role: 'editor',
      allow_download: true,
      revoked_at: null,
      expires_at: null,
      redeemed_by_user_id: null,
    });
    docShares.set('ds_legacy_md', {
      id: 'ds_legacy_md',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/legacy.md',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: null,
      role: 'editor',
      allow_download: true,
      revoked_at: null,
      expires_at: null,
      redeemed_by_user_id: null,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));
    const flushBridge = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
      await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
    };

    const makeMockDaemonSocket = (opts: { includeConditionalWrite: boolean; serverId: string }) => {
      const sentFrames: Array<Record<string, unknown>> = [];
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1,
        closed: false,
        send(data: string | Buffer, _o?: unknown, cb?: (err?: Error) => void) {
          const msg = JSON.parse(String(data)) as Record<string, unknown>;
          sentFrames.push(msg);
          if (msg.type === 'fs.read' && msg.statOnly) {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: 'fs.read_response',
                requestId: msg.requestId,
                status: 'ok',
                size: 16,
                mtime: 1700000000000,
                ...(opts.includeConditionalWrite ? { dev: 1, ino: 101 } : {}),
              }));
            });
          } else if (msg.type === 'fs.read') {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: 'fs.read_response',
                requestId: msg.requestId,
                status: 'ok',
                content: Buffer.from('PK\x03\x04legacy-bytes').toString('base64'),
                encoding: 'base64',
                size: 16,
                mtime: 1700000000000,
              }));
            });
          } else if (msg.type === 'fs.write' || msg.type === 'fs.rename' || msg.type === 'file.upload') {
            // Even if a legacy daemon ignores unknown fields and returns generic ok, server MUST never reach here!
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: msg.type === 'file.upload' ? 'file.upload_response' : `${msg.type}_response`,
                requestId: msg.requestId,
                uploadId: msg.uploadId,
                status: 'ok',
              }));
            });
          }
          cb?.();
        },
        close() {
          ws.readyState = 3;
          ws.closed = true;
          ws.emit('close');
        },
      });
      return { ws, sentFrames };
    };

    const bridge = WsBridge.get('srv-1');
    const cfgApp = buildApp(makeEnv(db, tmpStorageDir));
    const wopiApp = buildInternalWopiApp(makeEnv(db, tmpStorageDir));

    // 1. Modern daemon connects & advertises fs.conditional_write.v1 -> edit allowed & writable WOPI token issued
    const modern = makeMockDaemonSocket({ includeConditionalWrite: true, serverId: 'srv-1' });
    bridge.handleDaemonConnection(modern.ws as never, db as never, {} as never);
    modern.ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-1', token: 'srv-secret' }));
    await flushBridge();
    modern.ws.emit('message', JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: 'srv-1',
      capabilities: ['timeline.v1', FS_CONDITIONAL_WRITE_CAPABILITY_V1],
      helloEpoch: 1,
      sentAt: Date.now(),
    }));
    await flushBridge();

    const modernDocxCfgRes = await cfgApp.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/legacy.docx')}&mode=edit`,
      { headers: { Authorization: bearer('user-bob') } },
    );
    expect(modernDocxCfgRes.status).toBe(200);
    const modernDocxCfg = await modernDocxCfgRes.json() as { mode: string; wopiSrc: string; wopiAccessToken: string };
    expect(modernDocxCfg.mode).toBe('edit');
    const docxFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(modernDocxCfg.wopiSrc)![1]!);

    const modernMdCfgRes = await cfgApp.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/legacy.md')}&mode=edit`,
      { headers: { Authorization: bearer('user-bob') } },
    );
    const modernMdCfg = await modernMdCfgRes.json() as { mode: string; wopiSrc: string; wopiAccessToken: string };
    expect(modernMdCfg.mode).toBe('edit');
    const mdFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(modernMdCfg.wopiSrc)![1]!);

    // 2. Disconnect & reconnect as an OLD daemon that ignores conditional fields and does NOT advertise fs.conditional_write.v1.
    // Reconnect MUST wipe previous connection capability, even BEFORE or WITH an older daemon.hello.
    const legacy = makeMockDaemonSocket({ includeConditionalWrite: false, serverId: 'srv-1' });
    bridge.handleDaemonConnection(legacy.ws as never, db as never, {} as never);
    legacy.ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-1', token: 'srv-secret' }));
    await flushBridge();
    legacy.ws.emit('message', JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: 'srv-1',
      capabilities: ['timeline.v1'],
      helloEpoch: 1,
      sentAt: Date.now(),
    }));
    await flushBridge();
    legacy.sentFrames.length = 0;

    // 2a. New config request degrades gracefully to read-only view
    const degradedCfgRes = await cfgApp.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/legacy.docx')}&mode=edit`,
      { headers: { Authorization: bearer('user-bob') } },
    );
    expect(degradedCfgRes.status).toBe(200);
    expect(await degradedCfgRes.json()).toMatchObject({ enabled: true, engine: 'collabora', mode: 'view' });

    // 2b. Using the PRIOR writable token from step 1: CheckFileInfo is ReadOnly & GetFile succeeds (read-only preserved)
    const infoRes = await wopiApp.request(
      `/api/wopi/files/${docxFileId}?serverId=srv-1&access_token=${encodeURIComponent(modernDocxCfg.wopiAccessToken)}`,
    );
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({ UserCanWrite: false, ReadOnly: true, SupportsUpdate: false });

    const getRes = await wopiApp.request(
      `/api/wopi/files/${docxFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(modernDocxCfg.wopiAccessToken)}`,
    );
    expect(getRes.status).toBe(200);

    // 2c. Direct LOCK & PutFile (both binary .docx and text .md) using the prior writable token MUST fail 403
    // with ZERO file.upload, fs.write, or fs.rename frames sent to legacy daemon.
    legacy.sentFrames.length = 0;
    const lockLegacyRes = await wopiApp.request(
      `/api/wopi/files/${docxFileId}?serverId=srv-1&access_token=${encodeURIComponent(modernDocxCfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'legacy-lock' } },
    );
    expect(lockLegacyRes.status).toBe(403);

    const putDocxLegacyRes = await wopiApp.request(
      `/api/wopi/files/${docxFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(modernDocxCfg.wopiAccessToken)}`,
      {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'legacy-lock' },
        body: Buffer.from('PK\x03\x04resurrect-attempt'),
      },
    );
    expect(putDocxLegacyRes.status).toBe(403);

    const putMdLegacyRes = await wopiApp.request(
      `/api/wopi/files/${mdFileId}/contents?serverId=srv-1&access_token=${encodeURIComponent(modernMdCfg.wopiAccessToken)}`,
      {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'legacy-lock' },
        body: Buffer.from('# resurrect-attempt'),
      },
    );
    expect(putMdLegacyRes.status).toBe(403);

    expect(
      legacy.sentFrames.filter((f) => f.type === 'file.upload' || f.type === 'fs.write' || f.type === 'fs.rename'),
    ).toEqual([]);

    // 2d. commitServerFileFromWopi invoked directly also blocks legacy daemon before stat/upload/commit
    await expect(
      commitServerFileFromWopi(
        db,
        {
          type: 'onlyoffice-doc',
          serverId: 'srv-1',
          path: '/work/legacy.docx',
          actorId: 'user-bob',
          actorName: 'Bob',
          role: 'editor',
          allowDownload: true,
          shareId: 'ds_legacy_docx',
          userId: 'user-bob',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        {
          bytes: Buffer.from('PK\x03\x04direct-commit'),
          runWithWopiLockCheck: async (_sz, verify, writeFn) => writeFn(await verify()),
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      legacy.sentFrames.filter((f) => f.type === 'file.upload' || f.type === 'fs.write' || f.type === 'fs.rename'),
    ).toEqual([]);
  });

  it('binds binary writeFileToDaemon / commitServerFileFromWopi to connection generation and capability after file.upload ACK', async () => {
    const { db, docShares } = createWopiTestDb();
    docShares.set('ds_gen_docx', {
      id: 'ds_gen_docx',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/ack-switch.docx',
      share_mode: 'user',
      target_user_id: 'user-bob',
      participant_label: null,
      role: 'editor',
      allow_download: true,
      revoked_at: null,
      expires_at: null,
      redeemed_by_user_id: null,
    });

    const flushBridge = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
      await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
    };

    const connectDaemon = (opts: { includeConditionalWrite: boolean; holdUploadAck?: { gate: Promise<void> } }) => {
      const sentFrames: Array<Record<string, unknown>> = [];
      let uploadedAcked!: () => void;
      const uploadAckSent = new Promise<void>((r) => { uploadedAcked = r; });
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1,
        send(data: string | Buffer, _o?: unknown, cb?: (err?: Error) => void) {
          const msg = JSON.parse(String(data)) as Record<string, unknown>;
          sentFrames.push(msg);
          if (msg.type === 'file.upload') {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: 'file.upload_done',
                uploadId: msg.uploadId,
                status: 'ok',
              }));
              uploadedAcked();
            });
          } else if (msg.type === 'fs.read' && msg.statOnly) {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: 'fs.read_response',
                requestId: msg.requestId,
                status: 'ok',
                size: 12,
                mtime: 1700000000000,
                dev: 1,
                ino: 101,
              }));
            });
          } else if (msg.type === 'fs.rename') {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: 'fs.rename_response',
                requestId: msg.requestId,
                status: 'ok',
                mtime: 1700000005000,
              }));
            });
          } else if (msg.type === 'fs.delete') {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({
                type: 'fs.delete_response',
                requestId: msg.requestId,
                status: 'ok',
              }));
            });
          }
          cb?.();
        },
        close() {
          ws.readyState = 3;
          ws.emit('close');
        },
      });
      return { ws, sentFrames, uploadAckSent };
    };

    const bridge = WsBridge.get('srv-1');

    // 1. Start on modern daemon (gen 1), intercept sendFileTransferRequest after ACK resolves to switch to legacy daemon (gen 2)
    const d1 = connectDaemon({ includeConditionalWrite: true });
    bridge.handleDaemonConnection(d1.ws as never, db as never, {} as never);
    d1.ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-1', token: 'srv-secret' }));
    await flushBridge();
    d1.ws.emit('message', JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: 'srv-1',
      capabilities: ['timeline.v1', FS_CONDITIONAL_WRITE_CAPABILITY_V1],
      helloEpoch: 1,
      sentAt: Date.now(),
    }));
    await flushBridge();

    const realSendTransfer = bridge.sendFileTransferRequest.bind(bridge);
    const d2 = connectDaemon({ includeConditionalWrite: false });
    vi.spyOn(bridge, 'sendFileTransferRequest').mockImplementationOnce(async (...args) => {
      const ack = await realSendTransfer(...args);
      // Pause right AFTER file.upload ACK resolves and switch bridge socket to legacy daemon (gen 2)
      bridge.handleDaemonConnection(d2.ws as never, db as never, {} as never);
      d2.ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-1', token: 'srv-secret' }));
      await flushBridge();
      d2.ws.emit('message', JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: 'srv-1',
        capabilities: ['timeline.v1'],
        helloEpoch: 1,
        sentAt: Date.now(),
      }));
      await flushBridge();
      return ack;
    });

    await expect(
      writeFileToDaemon('srv-1', '/work/ack-switch.docx', Buffer.from('PK\x03\x04switch-legacy'), {
        isBinary: true,
        requireExisting: true,
        expectedMtime: 1700000000000,
        expectedSize: 12,
        expectedDev: 1,
        expectedIno: 101,
      }),
    ).rejects.toThrow(/daemon_generation_changed|daemon_conditional_write_unsupported/);
    expect(d2.sentFrames.filter((f) => f.type === 'fs.rename' || f.type === 'fs.write' || f.type === 'fs.delete')).toEqual([]);
    const uploadFrame = d1.sentFrames.find((f) => f.type === 'file.upload');
    expect(uploadFrame).toMatchObject({ stagingLeaseMs: 60_000 });
    expect(d1.sentFrames.filter((f) => f.type === 'fs.rename' || f.type === 'fs.delete')).toEqual([]);

    // 2. Also abort cleanly if socket reconnects to a DIFFERENT generation that still supports conditional write (gen 3 -> gen 4)
    const d3 = connectDaemon({ includeConditionalWrite: true });
    bridge.handleDaemonConnection(d3.ws as never, db as never, {} as never);
    d3.ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-1', token: 'srv-secret' }));
    await flushBridge();
    d3.ws.emit('message', JSON.stringify({
      type: P2P_MSG.DAEMON_HELLO,
      daemonId: 'srv-1',
      capabilities: ['timeline.v1', FS_CONDITIONAL_WRITE_CAPABILITY_V1],
      helloEpoch: 1,
      sentAt: Date.now(),
    }));
    await flushBridge();

    const d4 = connectDaemon({ includeConditionalWrite: true });
    vi.spyOn(bridge, 'sendFileTransferRequest').mockImplementationOnce(async (...args) => {
      const ack = await realSendTransfer(...args);
      bridge.handleDaemonConnection(d4.ws as never, db as never, {} as never);
      d4.ws.emit('message', JSON.stringify({ type: 'auth', serverId: 'srv-1', token: 'srv-secret' }));
      await flushBridge();
      d4.ws.emit('message', JSON.stringify({
        type: P2P_MSG.DAEMON_HELLO,
        daemonId: 'srv-1',
        capabilities: ['timeline.v1', FS_CONDITIONAL_WRITE_CAPABILITY_V1],
        helloEpoch: 1,
        sentAt: Date.now(),
      }));
      await flushBridge();
      return ack;
    });

    await expect(
      writeFileToDaemon('srv-1', '/work/ack-switch.docx', Buffer.from('PK\x03\x04switch-modern-gen'), {
        isBinary: true,
        requireExisting: true,
        expectedMtime: 1700000000000,
      }),
    ).rejects.toThrow(/daemon_generation_changed/);
    expect(d4.sentFrames.filter((f) => f.type === 'fs.rename' || f.type === 'fs.write' || f.type === 'fs.delete')).toEqual([]);

    // 3. Same generation + capability intact -> commitServerFileFromWopi succeeds and sends fs.rename cleanly
    d4.sentFrames.length = 0;
    const okRes = await commitServerFileFromWopi(
      db,
      {
        type: 'onlyoffice-doc',
        serverId: 'srv-1',
        path: '/work/ack-switch.docx',
        actorId: 'user-bob',
        actorName: 'Bob',
        role: 'editor',
        allowDownload: true,
        shareId: 'ds_gen_docx',
        userId: 'user-bob',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      {
        bytes: Buffer.from('PK\x03\x04same-gen-ok'),
        runWithWopiLockCheck: async (_sz, verify, writeFn) => writeFn(await verify()),
      },
    );
    expect(okRes.version).toBe(`1700000005000:${Buffer.from('PK\x03\x04same-gen-ok').length}`);
    expect(d4.sentFrames.some((f) => f.type === 'fs.rename' && f.requireExisting === true)).toBe(true);
  });

  it('refreshes rule summary and triggers async LLM auto-summary refinement on Collabora WOPI PutFile', async () => {
    const { db, docs } = createWopiTestDb();
    const storage = new LocalCloudDocStorage(tmpStorageDir);
    const initialBytes = await buildCloudDocBytesFromContent('.docx', 'Initial WOPI document content.');
    const initWrite = await storage.write('owner-1/cd_wopi_sum_v1', initialBytes);
    docs.set('cd_wopi_sum', {
      id: 'cd_wopi_sum',
      user_id: 'owner-1',
      folder_id: null,
      name: 'WOPI-Spec.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: initWrite.sizeBytes,
      content_sha256: initWrite.sha256,
      storage_key: 'owner-1/cd_wopi_sum_v1',
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: 'Initial WOPI document content.',
      ai_summary_source: 'auto',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));
    const app = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });

    const cfgRes = await app.request('/api/cloud-docs/cd_wopi_sum/onlyoffice/config?mode=edit', {
      headers: { Authorization: bearer('owner-1') },
    });
    expect(cfgRes.status).toBe(200);
    const cfg = await cfgRes.json() as { wopiAccessToken: string };

    // Lock first, then update via WOPI PutFile with server text completion hook active
    const lockRes = await app.request(
      `/api/wopi/files/cd_cd_wopi_sum?access_token=${encodeURIComponent(cfg.wopiAccessToken)}`,
      { method: 'POST', headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'wopi-sum-lock' } },
    );
    expect(lockRes.status).toBe(200);

    let releaseCompletion!: () => void;
    const completionGate = new Promise<void>((r) => { releaseCompletion = r; });
    const runServerTextCompletion = vi.fn(async () => {
      await completionGate;
      return { text: 'Collabora LLM refined summary sentence. Extra sentence ignored.', model: 'org-model' };
    });
    __setLoadedEnterpriseServerPluginForTests({
      runServerTextCompletion,
    } as Partial<EnterpriseServerPlugin> as EnterpriseServerPlugin);

    try {
      const updatedBytes = await buildCloudDocBytesFromContent('.docx', 'Collabora immediate rule paragraph summary.');
      const putRes = await app.request(
        `/api/wopi/files/cd_cd_wopi_sum/contents?access_token=${encodeURIComponent(cfg.wopiAccessToken)}`,
        { method: 'POST', headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'wopi-sum-lock' }, body: updatedBytes },
      );
      expect(putRes.status).toBe(200);
      // Immediate rule summary refreshed right after PutFile commit
      expect(docs.get('cd_wopi_sum')!.ai_summary).toBe('Collabora immediate rule paragraph summary.');

      releaseCompletion();
      await vi.waitFor(() => {
        expect(docs.get('cd_wopi_sum')!.ai_summary).toBe('Collabora LLM refined summary sentence.');
      });
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('builds mobile Collabora editor URLs with official ui_defaults & imcodes_mobile=1 while preserving read-only permissions', async () => {
    const mobileEditUrl = new URL(buildCollaboraEditorUrl(
      'https://im.example.com/collabora/browser/deadbeef/cool.html?permission=readonly',
      { wopiSrc: 'https://im.example.com/api/wopi/files/cd_123', lang: 'zh-CN', mobile: true, mode: 'edit' },
    ));
    expect(mobileEditUrl.searchParams.has('ui')).toBe(false);
    expect(mobileEditUrl.searchParams.get('ui_defaults')).toBe(COLLABORA_MOBILE_UI_DEFAULTS);
    expect(mobileEditUrl.searchParams.get('imcodes_mobile')).toBe('1');
    expect(mobileEditUrl.searchParams.get('permission')).toBeNull();
    expect(mobileEditUrl.searchParams.get('lang')).toBe('zh-CN');

    const mobileViewUrl = new URL(buildCollaboraEditorUrl(
      'https://im.example.com/collabora/browser/deadbeef/cool.html',
      { wopiSrc: 'https://im.example.com/api/wopi/files/cd_123', lang: 'en', mobile: true, mode: 'view' },
    ));
    expect(mobileViewUrl.searchParams.get('ui_defaults')).toBe(COLLABORA_MOBILE_UI_DEFAULTS);
    expect(mobileViewUrl.searchParams.get('imcodes_mobile')).toBe('1');
    expect(mobileViewUrl.searchParams.get('permission')).toBe('readonly');

    const desktopEditUrl = new URL(buildCollaboraEditorUrl(
      'https://im.example.com/collabora/browser/deadbeef/cool.html',
      { wopiSrc: 'https://im.example.com/api/wopi/files/cd_123', lang: 'en', mobile: false, mode: 'edit' },
    ));
    expect(desktopEditUrl.searchParams.has('ui_defaults')).toBe(false);
    expect(desktopEditUrl.searchParams.has('imcodes_mobile')).toBe(false);
    expect(desktopEditUrl.searchParams.has('ui')).toBe(false);

    // Real WOPI config + CheckFileInfo integration: editor gets writable mobile config; viewer stays strictly read-only
    const { db, docs, cloudShares } = createWopiTestDb();
    const tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-wopi-mobile-'));
    try {
      const storage = new LocalCloudDocStorage(tmpStorageDir);
      const initWrite = await storage.write(
        'owner-1/cd_mobile_v1',
        await buildCloudDocBytesFromContent('.docx', 'Mobile doc body'),
      );
    docs.set('cd_mobile', {
      id: 'cd_mobile',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Mobile.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: initWrite.sizeBytes,
      content_sha256: initWrite.sha256,
      storage_key: 'owner-1/cd_mobile_v1',
      doc_version: 1,
      ai_index_mode: 'auto',
      ai_summary: null,
      ai_summary_source: null,
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    });
    cloudShares.set('share-bob-ro', {
      id: 'share-bob-ro',
      target_kind: 'doc',
      target_id: 'cd_mobile',
      share_mode: 'user',
      target_user_id: 'user-bob',
      target_team_id: null,
      role: 'viewer',
      allow_download: false,
      revoked_at: null,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));
    const app = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });

    const ownerEditRes = await app.request('/api/cloud-docs/cd_mobile/onlyoffice/config?mode=edit&mobile=1&lang=zh-CN', {
      headers: { Authorization: bearer('owner-1') },
    });
    expect(ownerEditRes.status).toBe(200);
    const ownerCfg = await ownerEditRes.json() as {
      mode: string;
      collaboraUrl: string;
      collaboraUiDefaults?: string;
      wopiAccessToken: string;
    };
    expect(ownerCfg.mode).toBe('edit');
    expect(ownerCfg.collaboraUiDefaults).toBe(COLLABORA_MOBILE_UI_DEFAULTS);
    const parsedOwnerUrl = new URL(ownerCfg.collaboraUrl);
    expect(parsedOwnerUrl.searchParams.get('ui_defaults')).toBe(COLLABORA_MOBILE_UI_DEFAULTS);
    expect(parsedOwnerUrl.searchParams.get('imcodes_mobile')).toBe('1');
    expect(parsedOwnerUrl.searchParams.get('permission')).toBeNull();

    const ownerInfoRes = await app.request(
      `/api/wopi/files/cd_cd_mobile?access_token=${encodeURIComponent(ownerCfg.wopiAccessToken)}`,
    );
    expect(ownerInfoRes.status).toBe(200);
    expect(await ownerInfoRes.json()).toMatchObject({
      UserCanWrite: true,
      ReadOnly: false,
      HideSaveOption: false,
    });

    // Read-only collaborator cannot bypass UserCanWrite=false or permission=readonly even when requesting mode=edit&mobile=1
    const viewerRes = await app.request('/api/cloud-docs/cd_mobile/onlyoffice/config?mode=edit&mobile=1', {
      headers: { Authorization: bearer('user-bob') },
    });
    expect(viewerRes.status).toBe(200);
    const viewerCfg = await viewerRes.json() as {
      mode: string;
      collaboraUrl: string;
      wopiAccessToken: string;
    };
    expect(viewerCfg.mode).toBe('view');
    const parsedViewerUrl = new URL(viewerCfg.collaboraUrl);
    expect(parsedViewerUrl.searchParams.get('permission')).toBe('readonly');
    expect(parsedViewerUrl.searchParams.get('ui_defaults')).toBe(COLLABORA_MOBILE_UI_DEFAULTS);

    const viewerInfoRes = await app.request(
      `/api/wopi/files/cd_cd_mobile?access_token=${encodeURIComponent(viewerCfg.wopiAccessToken)}`,
    );
    expect(viewerInfoRes.status).toBe(200);
    expect(await viewerInfoRes.json()).toMatchObject({
      UserCanWrite: false,
      ReadOnly: true,
      HideSaveOption: true,
      HideExportOption: true,
      HidePrintOption: true,
    });

    // Server-file mobile Collabora config emits ui_defaults & imcodes_mobile=1 too
    const srvRes = await app.request('/api/server/srv-1/onlyoffice/config?path=%2Ftmp%2Freport.docx&mode=edit&mobile=1', {
      headers: { Authorization: bearer('owner-1') },
    });
    expect(srvRes.status).toBe(200);
    const srvCfg = await srvRes.json() as {
      collaboraUrl: string;
      collaboraUiDefaults?: string;
    };
    expect(srvCfg.collaboraUiDefaults).toBe(COLLABORA_MOBILE_UI_DEFAULTS);
    const parsedSrvUrl = new URL(srvCfg.collaboraUrl);
    expect(parsedSrvUrl.searchParams.get('ui_defaults')).toBe(COLLABORA_MOBILE_UI_DEFAULTS);
    expect(parsedSrvUrl.searchParams.get('imcodes_mobile')).toBe('1');
    expect(parsedSrvUrl.searchParams.get('permission')).toBeNull();
    } finally {
      fs.rmSync(tmpStorageDir, { recursive: true, force: true });
    }
  });

  it('rewrites cool.html with content-hash cache-busting query params, serves CSP-safe branding-pre.js, and bypasses 128-day stale asset cache', async () => {
    const sampleHtml = [
      '<!DOCTYPE html><html><head>',
      '<link rel="stylesheet" href="/collabora/browser/38e5d6ebeb/bundle.css" />',
      '<link rel="stylesheet" href="/collabora/browser/38e5d6ebeb/branding.css">',
      '</head><body>',
      '<script type="text/javascript" src="/collabora/browser/38e5d6ebeb/global.js"></script>',
      '<script src="/collabora/browser/38e5d6ebeb/bundle.js" defer></script>',
      '<script src="/collabora/browser/38e5d6ebeb/branding.js"></script>',
      '</body></html>',
    ].join('\n');

    const rewritten = rewriteCollaboraCoolHtml(sampleHtml, {
      cssHash: 'css111aaa222',
      jsHash: 'js333bbb444',
      preHash: 'pre555ccc666',
    });
    expect(rewritten).toContain('href="/collabora/browser/38e5d6ebeb/branding.css?v=css111aaa222"');
    expect(rewritten).toContain('src="/collabora/browser/38e5d6ebeb/branding.js?v=js333bbb444"');
    expect(rewritten).toContain('src="/collabora/browser/38e5d6ebeb/branding-pre.js?v=pre555ccc666"');
    expect(rewritten.indexOf('branding-pre.js?v=pre555ccc666')).toBeLessThan(rewritten.indexOf('global.js'));
    // Zero inline <script> or <style> tags (strict CSP compliance)
    expect(rewritten).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(rewritten).not.toMatch(/<style\b/i);
    // Idempotent if re-run
    expect(rewriteCollaboraCoolHtml(rewritten, {
      cssHash: 'css111aaa222',
      jsHash: 'js333bbb444',
      preHash: 'pre555ccc666',
    })).toBe(rewritten);

    // Live proxy route verification against local mock coolwsd
    clearCollaboraBrandingProxyCacheForTests();
    let cssBody = '/* v1 */';
    let jsBody = 'window.__v = 1;';
    let receivedPostBody = '';
    let receivedQuery = '';
    let upstreamCoolHtmlCalls = 0;
    const mockCoolwsd = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/collabora/browser/38e5d6ebeb/branding.css') {
        res.writeHead(200, {
          'Content-Type': 'text/css',
          'Cache-Control': 'max-age=11059200',
          'ETag': '"38e5d6ebeb"',
        });
        res.end(cssBody);
        return;
      }
      if (reqUrl.pathname === '/collabora/browser/38e5d6ebeb/branding.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'max-age=11059200',
          'ETag': '"38e5d6ebeb"',
        });
        res.end(jsBody);
        return;
      }
      if (reqUrl.pathname === '/collabora/browser/38e5d6ebeb/cool.html') {
        upstreamCoolHtmlCalls += 1;
        receivedQuery = reqUrl.search;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          receivedPostBody = Buffer.concat(chunks).toString('utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'SAMEORIGIN',
            'Content-Security-Policy':
              "style-src 'self'; script-src 'self' 'unsafe-eval'; frame-ancestors 'none' https://upstream.example.com imc.zhinet.work:* https: http: https://* http://*:* *.example.com https://*.evil.com https://%2A.evil.com localhost:* capacitor://evil.com *; default-src 'none'",
          });
          res.end(sampleHtml);
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockCoolwsd.listen(0, '127.0.0.1', resolve));
    const addr = mockCoolwsd.address() as { port: number };
    const { db } = createWopiTestDb();
    const tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wopi-proxy-test-'));
    try {
      const app = buildApp(
        makeEnv(db, tmpStorageDir, {
          COLLABORA_INTERNAL_URL: `http://127.0.0.1:${addr.port}`,
          COLLABORA_PUBLIC_URL: 'https://im.example.com/collabora',
        }),
      );

      // 1. POST cool.html forwards token body + query and injects versioned asset query strings
      const res1 = await app.request('/collabora/browser/38e5d6ebeb/cool.html?WOPISrc=test&permission=readonly&imcodes_mobile=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'access_token=tok_123&access_token_ttl=999999',
      });
      expect(res1.status).toBe(200);
      expect(receivedQuery).toBe('?WOPISrc=test&permission=readonly&imcodes_mobile=1');
      expect(receivedPostBody).toBe('access_token=tok_123&access_token_ttl=999999');
      expect(res1.headers.get('cache-control')).toBe('no-store');
      expect(res1.headers.get('x-frame-options')).toBeNull();
      const csp1 = res1.headers.get('content-security-policy') ?? '';
      expect(csp1).toContain("script-src 'self' 'unsafe-eval'");
      const frameAncestorsDirective = csp1.split(';').map((s) => s.trim()).find((s) => s.toLowerCase().startsWith('frame-ancestors ')) ?? '';
      expect(frameAncestorsDirective).toBeTruthy();
      const ancestorTokens = frameAncestorsDirective.split(/\s+/).slice(1);
      expect(ancestorTokens).not.toContain("'none'");
      expect(ancestorTokens).not.toContain('*');
      expect(ancestorTokens).not.toContain('https:');
      expect(ancestorTokens).not.toContain('http:');
      expect(ancestorTokens).not.toContain('https://*');
      expect(ancestorTokens).not.toContain('http://*:*');
      expect(ancestorTokens).not.toContain('*.example.com');
      expect(ancestorTokens).not.toContain('https://*.evil.com');
      expect(ancestorTokens).not.toContain('https://%2A.evil.com');
      expect(ancestorTokens).not.toContain('localhost:*');
      expect(ancestorTokens).not.toContain('capacitor://evil.com');
      expect(ancestorTokens).toContain("'self'");
      expect(ancestorTokens).toContain('https://im.example.com');
      expect(ancestorTokens).toContain('https://upstream.example.com');
      expect(ancestorTokens).toContain('imc.zhinet.work:*');
      for (const expectedNativeAncestor of CSP_TRUSTED_NATIVE_FRAME_ANCESTORS) {
        expect(ancestorTokens).toContain(expectedNativeAncestor);
      }

      // Multi-policy comma-separated CSP keeps policies isolated while filtering wildcards/schemes per policy
      const multiPolicy = rewriteCollaboraCspHeader(
        "style-src 'self' 'sha256-abc,def'; frame-ancestors https://a.example.com https: https://*, script-src 'self' 'unsafe-eval'; frame-ancestors 'none' https://b.example.com *.com http://*:*",
        {
          SERVER_URL: 'https://app.example.com',
          COLLABORA_PUBLIC_URL: 'https://office.example.com/collabora',
          ALLOWED_ORIGINS: 'https://extra.example.com',
        },
      );
      const splitPolicies = multiPolicy.split(/,\s*(?=[a-z-]+\s)/i);
      expect(splitPolicies).toHaveLength(2);
      expect(splitPolicies[0]).toContain("style-src 'self' 'sha256-abc,def'");
      expect(splitPolicies[0]).toContain('https://a.example.com');
      expect(splitPolicies[0]).not.toContain('https://b.example.com');
      expect(splitPolicies[0]).not.toMatch(/\shttps:(?:\s|;|$)/);
      expect(splitPolicies[0]).not.toContain('https://*');
      expect(splitPolicies[0]).toContain('capacitor://localhost');
      expect(splitPolicies[1]).toContain("script-src 'self' 'unsafe-eval'");
      expect(splitPolicies[1]).toContain('https://b.example.com');
      expect(splitPolicies[1]).not.toContain('https://a.example.com');
      expect(splitPolicies[1]).not.toContain('*.com');
      expect(splitPolicies[1]).not.toContain('http://*:*');
      expect(splitPolicies[1]).not.toContain("'none'");
      expect(splitPolicies[1]).toContain('capacitor://localhost');

      const partialMultiPolicy = rewriteCollaboraCspHeader(
        "default-src 'self', script-src 'self' 'unsafe-eval'; frame-ancestors https://only-second.example.com https:",
        { SERVER_URL: 'https://app.example.com' },
      );
      expect(partialMultiPolicy).toMatch(/^default-src 'self',\s*script-src 'self' 'unsafe-eval';\s*frame-ancestors /);
      expect(partialMultiPolicy).toContain('https://only-second.example.com');
      expect(partialMultiPolicy).not.toMatch(/\shttps:(?:\s|,|;|$)/);

      // Duplicate frame-ancestors within the same policy: browsers honor ONLY the first occurrence; later duplicates must be dropped
      const duplicateInSamePolicy = rewriteCollaboraCspHeader(
        "default-src 'self'; frame-ancestors https://first-only.example.com; script-src 'self'; frame-ancestors https://ignored-duplicate.example.com",
        { SERVER_URL: 'https://app.example.com' },
      );
      expect(duplicateInSamePolicy).toContain('https://first-only.example.com');
      expect(duplicateInSamePolicy).not.toContain('https://ignored-duplicate.example.com');
      expect(duplicateInSamePolicy.match(/\bframe-ancestors\b/gi)).toHaveLength(1);
      expect(duplicateInSamePolicy).toContain("script-src 'self'");

      const noUpstreamCsp = rewriteCollaboraCspHeader(null, {
        SERVER_URL: 'https://app.example.com',
        COLLABORA_PUBLIC_URL: 'https://office.example.com/collabora',
        ALLOWED_ORIGINS: 'https://extra.example.com',
      });
      expect(noUpstreamCsp).toContain('frame-ancestors');
      expect(noUpstreamCsp).toContain('https://app.example.com');
      expect(noUpstreamCsp).toContain('https://office.example.com');
      expect(noUpstreamCsp).toContain('https://extra.example.com');
      expect(noUpstreamCsp).toContain('capacitor://localhost');
      expect(noUpstreamCsp.split(/\s+/)).not.toContain('*');
      const html1 = await res1.text();
      const expectedCssHash1 = sha256Hex(Buffer.from('/* v1 */')).slice(0, 12);
      const expectedJsHash1 = sha256Hex(Buffer.from('window.__v = 1;')).slice(0, 12);
      expect(html1).toContain(`branding.css?v=${expectedCssHash1}`);
      expect(html1).toContain(`branding.js?v=${expectedJsHash1}`);
      expect(html1).toMatch(/branding-pre\.js\?v=[0-9a-f]{12}/);

      // 2. Updating mounted branding files changes ?v=<hash> even though coolwsd ETag stays "38e5d6ebeb"
      cssBody = '/* v2 updated */';
      jsBody = 'window.__v = 2;';
      clearCollaboraBrandingProxyCacheForTests();
      const res2 = await app.request('/collabora/browser/38e5d6ebeb/cool.html?WOPISrc=test');
      expect(res2.status).toBe(200);
      const html2 = await res2.text();
      const expectedCssHash2 = sha256Hex(Buffer.from('/* v2 updated */')).slice(0, 12);
      const expectedJsHash2 = sha256Hex(Buffer.from('window.__v = 2;')).slice(0, 12);
      expect(expectedCssHash2).not.toBe(expectedCssHash1);
      expect(expectedJsHash2).not.toBe(expectedJsHash1);
      expect(html2).toContain(`branding.css?v=${expectedCssHash2}`);
      expect(html2).toContain(`branding.js?v=${expectedJsHash2}`);

      // 3. Serves branding-pre.js with no-cache & rejects invalid version path traversal
      const preRes = await app.request('/collabora/browser/38e5d6ebeb/branding-pre.js');
      expect(preRes.status).toBe(200);
      expect(preRes.headers.get('cache-control')).toBe('no-cache, must-revalidate');
      expect(await preRes.text()).toContain('imcodes-collabora-mobile');

      const badRes = await app.request('/collabora/browser/..%2Fetc/cool.html');
      expect(badRes.status).toBe(404);

      // 3b. Streaming chunked POST without Content-Length exceeding 256 KiB aborts boundedly with 413 without hitting upstream
      const callsBeforeTooLarge = upstreamCoolHtmlCalls;
      let chunksPulled = 0;
      const chunkedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(64 * 1024).fill(97));
        },
      });
      const streamedReq = new Request('http://localhost/collabora/browser/38e5d6ebeb/cool.html?WOPISrc=test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: chunkedStream,
        // @ts-expect-error Node fetch RequestInit supports duplex half for streaming bodies
        duplex: 'half',
      });
      expect(streamedReq.headers.has('content-length')).toBe(false);
      const tooLargeRes = await app.request(streamedReq);
      expect(tooLargeRes.status).toBe(413);
      expect(upstreamCoolHtmlCalls).toBe(callsBeforeTooLarge);
      expect(chunksPulled).toBeLessThan(10);

      // 4. Returns 404 when Collabora is disabled
      const disabledApp = buildApp(
        makeEnv(db, tmpStorageDir, {
          OFFICE_ENGINE: 'onlyoffice',
          COLLABORA_ENABLED: 'false',
          ONLYOFFICE_ENABLED: 'true',
        }),
      );
      const disabledRes = await disabledApp.request('/collabora/browser/38e5d6ebeb/cool.html');
      expect(disabledRes.status).toBe(404);
    } finally {
      clearCollaboraBrandingProxyCacheForTests();
      await new Promise<void>((resolve) => mockCoolwsd.close(() => resolve()));
      fs.rmSync(tmpStorageDir, { recursive: true, force: true });
    }
  });

  it('validates clientOrigin fail-closed whitelist and preserves native PostMessageOrigin in cloud_doc and server_file CheckFileInfo', async () => {
    const unitEnv = {
      SERVER_URL: 'https://app.example.com',
      COLLABORA_PUBLIC_URL: 'https://office.example.com/collabora',
      ALLOWED_ORIGINS: 'https://allowed.example.com, *',
    };
    expect(resolveCollaboraTrustedOrigins(unitEnv)).toEqual([
      'https://app.example.com',
      'https://office.example.com',
      'https://allowed.example.com',
    ]);
    expect(resolvePostMessageOrigin(unitEnv)).toBe('https://app.example.com');

    // Accepted native & configured origins
    expect(resolveAllowedClientOrigin('https://localhost', unitEnv)).toBe('https://localhost');
    expect(resolveAllowedClientOrigin('https://localhost:8443', unitEnv)).toBe('https://localhost:8443');
    expect(resolveAllowedClientOrigin('http://localhost:5173', unitEnv)).toBe('http://localhost:5173');
    expect(resolveAllowedClientOrigin('capacitor://localhost', unitEnv)).toBe('capacitor://localhost');
    expect(resolveAllowedClientOrigin('ionic://localhost', unitEnv)).toBe('ionic://localhost');
    expect(resolveAllowedClientOrigin('app://localhost', unitEnv)).toBe('app://localhost');
    expect(resolveAllowedClientOrigin('tauri://localhost', unitEnv)).toBe('tauri://localhost');
    expect(resolveAllowedClientOrigin('https://allowed.example.com', unitEnv)).toBe('https://allowed.example.com');

    // Rejected spoofed / untrusted / malformed origins
    for (const badOrigin of [
      null,
      undefined,
      '',
      '*',
      'null',
      'https://evil.com',
      'https://localhost.evil.com',
      'https://sub.localhost',
      'capacitor://evil.com',
      'capacitor://localhost:8080',
      'capacitor://localhost/path',
      'https://user:pass@localhost',
      'https://localhost/extra',
      'https://localhost?q=1',
      'javascript:alert(1)',
      'https://localhost:0',
    ]) {
      expect(resolveAllowedClientOrigin(badOrigin, unitEnv)).toBeNull();
    }

    // Request Origin header overrides untrusted or spoofed ?clientOrigin=
    expect(resolveRequestWopiPostMessageOrigin('https://evil.com', 'https://localhost', unitEnv)).toBeUndefined();
    expect(resolveRequestWopiPostMessageOrigin('null', 'https://localhost', unitEnv)).toBeUndefined();
    expect(resolveRequestWopiPostMessageOrigin('capacitor://localhost', 'https://evil.com', unitEnv)).toBe('capacitor://localhost');
    expect(resolveRequestWopiPostMessageOrigin(undefined, 'https://localhost:5173', unitEnv)).toBe('https://localhost:5173');

    // End-to-end cloud_doc & server_file WOPI PostMessageOrigin flow
    const { db, docs } = createWopiTestDb();
    const tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wopi-origin-test-'));
    try {
      const storage = new LocalCloudDocStorage(tmpStorageDir);
      const docxBytes = await buildCloudDocBytesFromContent('.docx', 'native origin test');
      const written = await storage.write('owner-1/cd_origin_v1', docxBytes);
      docs.set('cd_origin', {
        id: 'cd_origin',
        user_id: 'owner-1',
        folder_id: null,
        name: 'origin.docx',
        ext: '.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        storage_key: 'owner-1/cd_origin_v1',
        size_bytes: written.sizeBytes,
        content_sha256: written.sha256,
        doc_version: 1,
        ai_index_mode: 'auto',
        ai_summary: null,
        ai_summary_source: null,
        created_at: 1000,
        updated_at: 1000,
        last_opened_at: null,
      });

      const daemonWs = new EventEmitter();
      const fakeBridge = {
        daemonWs,
        sendToDaemon: vi.fn((raw: string) => {
          const msg = JSON.parse(raw) as { type: string; requestId: string };
          queueMicrotask(() => {
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              size: docxBytes.length,
              mtime: 1700000000000,
            }));
          });
        }),
        sendFileTransferRequest: vi.fn(),
        isDaemonConnected: () => true,
        hasDaemonCapability: (cap: string) => cap === FS_CONDITIONAL_WRITE_CAPABILITY_V1,
      };
      vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
      vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));

      const app = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage });

      // 1. iOS Capacitor / HTTPS localhost WebView preserves native origin
      for (const nativeOrigin of ['https://localhost', 'capacitor://localhost']) {
        const cfgRes = await app.request(
          `/api/cloud-docs/cd_origin/onlyoffice/config?mode=edit&clientOrigin=${encodeURIComponent(nativeOrigin)}`,
          {
            headers: {
              Authorization: bearer('owner-1'),
              Origin: nativeOrigin,
            },
          },
        );
        expect(cfgRes.status).toBe(200);
        const cfg = await cfgRes.json() as { wopiAccessToken: string };
        const infoRes = await app.request(
          `/api/wopi/files/cd_cd_origin?access_token=${encodeURIComponent(cfg.wopiAccessToken)}`,
        );
        expect(infoRes.status).toBe(200);
        expect(await infoRes.json()).toMatchObject({ PostMessageOrigin: nativeOrigin });
      }

      // 2. server_file route preserves capacitor://localhost origin into CheckFileInfo
      const srvCfgRes = await app.request(
        `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/tmp/report.docx')}&mode=edit&clientOrigin=${encodeURIComponent('capacitor://localhost')}`,
        {
          headers: {
            Authorization: bearer('owner-1'),
            Origin: 'capacitor://localhost',
          },
        },
      );
      expect(srvCfgRes.status).toBe(200);
      const srvCfg = await srvCfgRes.json() as { wopiSrc: string; wopiAccessToken: string };
      const srvFileId = decodeURIComponent(/\/api\/wopi\/files\/([^?]+)/.exec(srvCfg.wopiSrc)![1]!);
      const srvInfoRes = await app.request(
        `/api/wopi/files/${encodeURIComponent(srvFileId)}?serverId=srv-1&access_token=${encodeURIComponent(srvCfg.wopiAccessToken)}`,
      );
      expect(srvInfoRes.status).toBe(200);
      expect(await srvInfoRes.json()).toMatchObject({ PostMessageOrigin: 'capacitor://localhost' });

      // 3. Untrusted Origin / clientOrigin falls back to configured SERVER_URL origin (fail-closed)
      const evilHeaderRes = await app.request(
        `/api/cloud-docs/cd_origin/onlyoffice/config?mode=edit&clientOrigin=${encodeURIComponent('https://localhost')}`,
        {
          headers: {
            Authorization: bearer('owner-1'),
            Origin: 'https://evil.com',
          },
        },
      );
      expect(evilHeaderRes.status).toBe(200);
      const evilHeaderCfg = await evilHeaderRes.json() as { wopiAccessToken: string };
      const evilHeaderInfo = await app.request(
        `/api/wopi/files/cd_cd_origin?access_token=${encodeURIComponent(evilHeaderCfg.wopiAccessToken)}`,
      );
      expect(await evilHeaderInfo.json()).toMatchObject({ PostMessageOrigin: 'https://im.example.com' });

      const evilQueryRes = await app.request(
        `/api/cloud-docs/cd_origin/onlyoffice/config?mode=edit&clientOrigin=${encodeURIComponent('https://localhost.evil.com')}`,
        {
          headers: { Authorization: bearer('owner-1') },
        },
      );
      expect(evilQueryRes.status).toBe(200);
      const evilQueryCfg = await evilQueryRes.json() as { wopiAccessToken: string };
      const evilQueryInfo = await app.request(
        `/api/wopi/files/cd_cd_origin?access_token=${encodeURIComponent(evilQueryCfg.wopiAccessToken)}`,
      );
      expect(await evilQueryInfo.json()).toMatchObject({ PostMessageOrigin: 'https://im.example.com' });
    } finally {
      fs.rmSync(tmpStorageDir, { recursive: true, force: true });
    }
  });

  it('defaults mobile config requests to view without admitting edit sessions and unconditionally enforces readonly permission on Collabora view URLs', async () => {
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: false, isMobile: false, requestedMode: 'edit' })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: false, isMobile: true, requestedMode: 'edit' })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: true })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: true, requestedMode: 'bogus' })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: true, requestedMode: 'EDIT' })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: true, requestedMode: ' edit ' })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: true, requestedMode: 'view' })).toBe('view');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: true, requestedMode: 'edit' })).toBe('edit');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: false })).toBe('edit');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: false, requestedMode: 'VIEW' })).toBe('edit');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: false, requestedMode: ' view ' })).toBe('edit');
    expect(resolveOnlyOfficeEffectiveMode({ canEdit: true, isMobile: false, requestedMode: 'view' })).toBe('view');

    // buildCollaboraEditorUrl unconditionally overwrites existing permission=edit on mode=view
    const overwrittenViewUrl = new URL(buildCollaboraEditorUrl(
      'https://im.example.com/collabora/browser/deadbeef/cool.html?permission=edit',
      { wopiSrc: 'https://im.example.com/api/wopi/files/cd_123', mode: 'view', mobile: true },
    ));
    expect(overwrittenViewUrl.searchParams.getAll('permission')).toEqual(['readonly']);

    const preservedViewUrl = new URL(buildCollaboraEditorUrl(
      'https://im.example.com/collabora/browser/deadbeef/cool.html?permission=readonly',
      { wopiSrc: 'https://im.example.com/api/wopi/files/cd_123', mode: 'view' },
    ));
    expect(preservedViewUrl.searchParams.getAll('permission')).toEqual(['readonly']);

    const clearedEditUrl = new URL(buildCollaboraEditorUrl(
      'https://im.example.com/collabora/browser/deadbeef/cool.html?permission=readonly',
      { wopiSrc: 'https://im.example.com/api/wopi/files/cd_123', mode: 'edit' },
    ));
    expect(clearedEditUrl.searchParams.has('permission')).toBe(false);

    const { db, docs, editorSessions } = createWopiTestDb();
    const tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-wopi-mob-def-'));
    try {
      const storage = new LocalCloudDocStorage(tmpStorageDir);
      const initWrite = await storage.write(
        'owner-1/cd_mob_def_v1',
        await buildCloudDocBytesFromContent('.docx', 'Mobile default check'),
      );
      docs.set('cd_mob_def', {
        id: 'cd_mob_def',
        user_id: 'owner-1',
        folder_id: null,
        name: 'MobileDefault.docx',
        ext: '.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size_bytes: initWrite.sizeBytes,
        content_sha256: initWrite.sha256,
        storage_key: 'owner-1/cd_mob_def_v1',
        doc_version: 1,
        ai_index_mode: 'auto',
        ai_summary: null,
        ai_summary_source: null,
        created_at: 1000,
        updated_at: 1000,
        last_opened_at: null,
      });

      vi.stubGlobal('fetch', vi.fn(async () => new Response(UPSTREAM_DISCOVERY_XML, { status: 200 })));
      const bridge = new WsBridge();
      const app = buildApp(makeEnv(db, tmpStorageDir), { cloudDocStorage: storage, wsBridge: bridge });

      // Cloud doc: mobile=1 with omitted mode defaults to view and admits zero edit sessions
      const mobOmitRes = await app.request('/api/cloud-docs/cd_mob_def/onlyoffice/config?mobile=1', {
        headers: { Authorization: bearer('owner-1') },
      });
      expect(mobOmitRes.status).toBe(200);
      const mobOmitBody = await mobOmitRes.json() as { mode: string; collaboraUrl: string };
      expect(mobOmitBody.mode).toBe('view');
      expect(new URL(mobOmitBody.collaboraUrl).searchParams.getAll('permission')).toEqual(['readonly']);
      expect(editorSessions.size).toBe(0);

      // Cloud doc: mobile=1 with non-exact mode (invalid, uppercase, whitespace-padded) defaults to view and admits zero edit sessions
      for (const badMode of ['invalid', 'EDIT', ' edit ']) {
        const mobBadRes = await app.request(
          `/api/cloud-docs/cd_mob_def/onlyoffice/config?mobile=1&mode=${encodeURIComponent(badMode)}`,
          { headers: { Authorization: bearer('owner-1') } },
        );
        expect(mobBadRes.status).toBe(200);
        const mobBadBody = await mobBadRes.json() as { mode: string; collaboraUrl: string };
        expect(mobBadBody.mode).toBe('view');
        expect(new URL(mobBadBody.collaboraUrl).searchParams.getAll('permission')).toEqual(['readonly']);
        expect(editorSessions.size).toBe(0);
      }

      // Server file route: mobile=1 with non-exact mode also defaults to view; desktop non-exact 'view' preserves legacy edit default
      for (const badMode of ['EDIT', ' edit ']) {
        const srvMobBadRes = await app.request(
          `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/spec.docx')}&mobile=1&mode=${encodeURIComponent(badMode)}`,
          { headers: { Authorization: bearer('owner-1') } },
        );
        expect(srvMobBadRes.status).toBe(200);
        const srvMobBadBody = await srvMobBadRes.json() as { mode: string; collaboraUrl: string };
        expect(srvMobBadBody.mode).toBe('view');
        expect(new URL(srvMobBadBody.collaboraUrl).searchParams.getAll('permission')).toEqual(['readonly']);
      }
      for (const legacyNonView of ['VIEW', ' view ']) {
        const srvDeskNonExact = await app.request(
          `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/spec.docx')}&mode=${encodeURIComponent(legacyNonView)}`,
          { headers: { Authorization: bearer('owner-1') } },
        );
        expect(srvDeskNonExact.status).toBe(200);
        expect((await srvDeskNonExact.json() as { mode: string }).mode).toBe('edit');
      }

      // Cloud doc: desktop (no mobile param) with omitted or non-exact 'view' keeps legacy edit default
      const deskOmitRes = await app.request('/api/cloud-docs/cd_mob_def/onlyoffice/config', {
        headers: { Authorization: bearer('owner-1') },
      });
      expect(deskOmitRes.status).toBe(200);
      expect((await deskOmitRes.json() as { mode: string }).mode).toBe('edit');
      expect(editorSessions.size).toBe(1);
      for (const legacyNonView of ['VIEW', ' view ']) {
        const deskNonExact = await app.request(
          `/api/cloud-docs/cd_mob_def/onlyoffice/config?mode=${encodeURIComponent(legacyNonView)}`,
          { headers: { Authorization: bearer('owner-1') } },
        );
        expect(deskNonExact.status).toBe(200);
        expect((await deskNonExact.json() as { mode: string }).mode).toBe('edit');
      }

      // Cloud doc: explicit mobile=1&mode=edit still grants edit to editor
      const mobEditRes = await app.request('/api/cloud-docs/cd_mob_def/onlyoffice/config?mobile=1&mode=edit', {
        headers: { Authorization: bearer('owner-1') },
      });
      expect(mobEditRes.status).toBe(200);
      expect((await mobEditRes.json() as { mode: string }).mode).toBe('edit');

      // Server file route: mobile=1 omitting mode defaults to view; desktop omitting mode defaults to edit
      const srvMobRes = await app.request(
        `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/spec.docx')}&mobile=1`,
        { headers: { Authorization: bearer('owner-1') } },
      );
      expect(srvMobRes.status).toBe(200);
      const srvMobBody = await srvMobRes.json() as { mode: string; collaboraUrl: string };
      expect(srvMobBody.mode).toBe('view');
      expect(new URL(srvMobBody.collaboraUrl).searchParams.getAll('permission')).toEqual(['readonly']);

      const srvDeskRes = await app.request(
        `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/work/spec.docx')}`,
        { headers: { Authorization: bearer('owner-1') } },
      );
      expect(srvDeskRes.status).toBe(200);
      expect((await srvDeskRes.json() as { mode: string }).mode).toBe('edit');
    } finally {
      fs.rmSync(tmpStorageDir, { recursive: true, force: true });
    }
  });
});
