import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  buildApp,
  setupWebSocketUpgrade,
} from '../src/index.js';
import type { Database } from '../src/db/client.js';
import { loadEnv, type Env } from '../src/env.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import type { CloudDocRow, CloudDocShareRow } from '../src/db/cloud-docs.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';
import { WsBridge } from '../src/ws/bridge.js';
import { resetOnlyOfficeDocumentKeyCacheForTests, buildBlankDocumentBytes } from '../src/routes/onlyoffice.js';
import { CLOUD_DOC_ERROR_CODES } from '../../shared/cloud-docs.js';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
} from '../../shared/global-task-mode.js';

function resolvePortableOfficeCliBin(): string | null {
  const fromEnv = process.env.OFFICECLI_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (fs.existsSync('/usr/local/bin/officecli')) return '/usr/local/bin/officecli';
  return null;
}

const PORTABLE_OFFICECLI_BIN = resolvePortableOfficeCliBin();
const JWT_KEY = 'phase1-concurrency-l1-signing-key-32ch!!';
const OO_SECRET = 'phase1-concurrency-oo-secret-32chars!!';

function createConcurrencyTestDb() {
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
  const servers = new Map<string, { id: string; name: string; user_id: string; team_id: string | null; token_hash: string; revoked_at: number | null }>([
    ['srv-1', { id: 'srv-1', name: 'Node 1', user_id: 'owner-1', team_id: null, token_hash: sha256Hex('srv-secret'), revoked_at: null }],
  ]);
  const docs = new Map<string, CloudDocRow>();
  const shares = new Map<string, CloudDocShareRow>();
  const documentShares = new Map<string, {
    id: string;
    server_id: string;
    target_kind: 'file' | 'folder';
    target_path: string;
    share_mode: 'user' | 'team' | 'external_link' | 'magic_invite';
    target_user_id: string;
    role: 'viewer' | 'editor';
    allow_download: boolean;
    expires_at: number | null;
    revoked_at: number | null;
    redeemed_by_user_id: string | null;
    share_token_hash?: string | null;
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
  const liveSockets = new Map<string, {
    doc_id: string;
    pod_id: string;
    conn_id: string;
    user_id: string;
    role: string;
    expires_at: number;
    last_seen_at: number;
  }>();
  const wsTickets = new Map<string, { token_hash: string; claims_json: string; expires_at: number }>();
  let wopiDbLocksReady = false;

  const db = {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM teams t JOIN team_members')) return [];
      if (s.includes('FROM team_members')) return [];
      if (s.includes('FROM cloud_doc_shares WHERE target_kind = $1 AND target_id = $2 AND revoked_at IS NULL')) {
        const [kind, id] = params as [string, string];
        return [...shares.values()].filter((r) => r.revoked_at === null && r.target_kind === kind && r.target_id === id) as unknown as T[];
      }
      if (s.includes("FROM cloud_doc_shares WHERE revoked_at IS NULL AND share_mode = 'user' AND target_user_id = $1")) {
        const uid = params[0] as string;
        return [...shares.values()].filter((r) => r.revoked_at === null && r.share_mode === 'user' && r.target_user_id === uid) as unknown as T[];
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
        return [...documentShares.values()].filter((r) =>
          r.server_id === serverId && r.revoked_at === null && (r.expires_at === null || r.expires_at > now)
          && (r.target_user_id === userId || r.target_user_id === '*'),
        ) as unknown as T[];
      }
      return [];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users WHERE id = $1')) {
        return (users.get(params[0] as string) ?? null) as unknown as T | null;
      }
      if (s.includes('FROM servers WHERE id = $1') && s.includes('owner_status')) {
        const srv = servers.get(params[0] as string);
        if (!srv) return null;
        const owner = users.get(srv.user_id);
        const actor = params[1] ? users.get(params[1] as string) : undefined;
        return {
          ...srv,
          node_role: 'full',
          owner_status: owner?.status ?? 'active',
          actor_status: actor?.status ?? 'active',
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
      if (s.includes('FROM servers WHERE id = $1')) {
        return (servers.get(params[0] as string) ?? null) as unknown as T | null;
      }
      if (s.includes('FROM document_shares ds') && s.includes('WHERE ds.id = $1 AND ds.server_id = $2')) {
        const [id, serverId] = params as [string, string];
        const r = documentShares.get(id);
        return (r && r.server_id === serverId ? { device_lock_enabled: false, bound_device_hash: null, ...r } : null) as unknown as T | null;
      }
      if (s.includes('FROM document_shares WHERE server_id = $1 AND share_token_hash = $2')) {
        const [serverId, tokenHash] = params as [string, string];
        const found = [...documentShares.values()].find((r) => r.server_id === serverId && r.share_token_hash === tokenHash);
        return (found ? { device_lock_enabled: false, bound_device_hash: null, ...found } : null) as unknown as T | null;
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
      if (s.includes('FROM cloud_doc_rollout_state')) {
        return { wopi_db_locks_ready: wopiDbLocksReady } as unknown as T;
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
        const row = editorSessions.get(`${docId}:${sessionKey}:${sessionId}`);
        if (row && row.status !== 'closed' && Number(row.expires_at) > now) {
          row.status = 'room_active';
          row.last_seen_at = now;
          return { ...row } as unknown as T;
        }
        return null;
      }
      if (s.startsWith('DELETE FROM cloud_doc_ws_tickets WHERE token_hash = $1')) {
        const [tokenHash, now] = params as [string, number];
        const row = wsTickets.get(tokenHash);
        if (!row) return null;
        wsTickets.delete(tokenHash);
        if (row.expires_at <= now) return null;
        return { claims_json: row.claims_json } as unknown as T;
      }
      if (s.startsWith('UPDATE cloud_docs SET storage_key = $1')) {
        const [storage_key, size_bytes, content_sha256, doc_version, updated_at, id, userId, expectedVersion, save_seq] =
          params as [string, number, string, number, number, string, string, number, number];
        const row = docs.get(id);
        if (!row || row.user_id !== userId || Number(row.doc_version) !== expectedVersion) return null;
        row.storage_key = storage_key;
        row.size_bytes = size_bytes;
        row.content_sha256 = content_sha256;
        row.doc_version = doc_version;
        row.updated_at = updated_at;
        row.save_seq = save_seq;
        row.write_lease_token = null;
        row.write_lease_expires_at = 0;
        return { ...row } as unknown as T;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('UPDATE cloud_docs SET write_lease_token = $1')) {
        const [token, epoch, expiresAt, docId] = params as [string, number, number, string];
        const row = docs.get(docId);
        if (row) {
          row.write_lease_token = token;
          row.write_lease_epoch = epoch;
          row.write_lease_expires_at = expiresAt;
        }
        return { changes: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE cloud_docs SET write_lease_token = NULL')) {
        const [docId] = params as [string];
        const row = docs.get(docId);
        if (row) {
          row.write_lease_token = null;
          row.write_lease_expires_at = 0;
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
      if (s.startsWith('DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2')) {
        const [docId, sessionKey] = params as [string, string];
        for (const [k, v] of editorSessions.entries()) {
          if (v.doc_id === docId && v.session_key === sessionKey) editorSessions.delete(k);
        }
        return { changes: 1 };
      }
      if (s.startsWith('INSERT INTO cloud_doc_live_sockets')) {
        const [doc_id, pod_id, conn_id, user_id, role, _gen, _key, _room, _eng, _mode, expires_at, last_seen_at] = params as [
          string, string, string, string, string, number, string | null, string | null, string | null, string | null, number, number,
        ];
        liveSockets.set(`${pod_id}:${conn_id}:${doc_id}`, { doc_id, pod_id, conn_id, user_id, role, expires_at, last_seen_at });
        return { changes: 1 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_live_sockets WHERE pod_id = $1 AND conn_id = $2 AND doc_id = $3')) {
        const [podId, connId, docId] = params as [string, string, string];
        liveSockets.delete(`${podId}:${connId}:${docId}`);
        return { changes: 1 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_live_sockets WHERE pod_id = $1 AND conn_id = $2')) {
        const [podId, connId] = params as [string, string];
        for (const [k, v] of liveSockets.entries()) {
          if (v.pod_id === podId && v.conn_id === connId) liveSockets.delete(k);
        }
        return { changes: 1 };
      }
      if (s.startsWith('DELETE FROM cloud_doc_ws_tickets WHERE expires_at <=')) {
        const [now] = params as [number];
        for (const [k, v] of wsTickets.entries()) {
          if (v.expires_at <= now) wsTickets.delete(k);
        }
        return { changes: 1 };
      }
      if (s.startsWith('INSERT INTO cloud_doc_ws_tickets')) {
        const [tokenHash, claimsJson, expiresAt] = params as [string, string, number];
        wsTickets.set(tokenHash, { token_hash: tokenHash, claims_json: claimsJson, expires_at: expiresAt });
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    transaction: async <R>(fn: (tx: Database) => Promise<R>): Promise<R> => fn(db),
  } as unknown as Database;

  return {
    db,
    users,
    servers,
    docs,
    shares,
    documentShares,
    wopiLocks,
    editorSessions,
    liveSockets,
    setWopiDbLocksReady: (v: boolean) => { wopiDbLocksReady = v; },
  };
}

function bearer(userId: string) {
  return { Authorization: `Bearer ${signJwt({ sub: userId, role: 'member' }, JWT_KEY, 3600)}` };
}

describe('Phase 1 Concurrency Fence, Tri-State, Drain Gate & L1 Hot-Sync', () => {
  let tmpDir: string;
  let storage: LocalCloudDocStorage;

  beforeEach(() => {
    resetOnlyOfficeDocumentKeyCacheForTests();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-l1-'));
    storage = new LocalCloudDocStorage(tmpDir);
    if (PORTABLE_OFFICECLI_BIN) {
      process.env.OFFICECLI_BIN = PORTABLE_OFFICECLI_BIN;
    }
  });

  afterEach(() => {
    delete process.env.OFFICECLI_BIN;
    globalTaskHub.setServerDocAccessVerifier(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeEnv(db: Database, overrides: Partial<Env> = {}): Env {
    return {
      DB: db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'test-bot-key',
      ALLOWED_ORIGINS: 'https://app.im.codes',
      SERVER_URL: 'https://app.im.codes',
      IMCODES_CLOUD_DOCS_DIR: tmpDir,
      OFFICE_ENGINE: 'onlyoffice',
      ONLYOFFICE_ENABLED: 'true',
      ONLYOFFICE_PUBLIC_URL: 'https://app.im.codes/onlyoffice',
      ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice:80',
      ONLYOFFICE_JWT_SECRET: OO_SECRET,
      CLOUD_DOC_AI_WRITES_ENABLED: 'true',
      NODE_ENV: 'test',
      ...overrides,
    } as unknown as Env;
  }

  it.each([
    [undefined, 'true'],
    ['   ', 'true'],
    [' false ', 'false'],
    ['0', '0'],
    [' TRUE ', 'TRUE'],
  ])('loads the AI writes flag %s as %s', (value, expected) => {
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/unused');
    vi.stubEnv('JWT_SIGNING_KEY', JWT_KEY);
    vi.stubEnv('CLOUD_DOC_AI_WRITES_ENABLED', value);
    expect(loadEnv().CLOUD_DOC_AI_WRITES_ENABLED).toBe(expected);
  });

  it('P0-1/P0-2 HTTP gate: rejects validateAfter=false, preserves old version/storage_key on validate failure, and blocks ALL persistent routes in Stage-A', async () => {
    const mem = createConcurrencyTestDb();
    const initialBytes = await buildBlankDocumentBytes('.docx');
    const written = await storage.write('owner-1/cdoc_gate_v1', initialBytes);
    mem.docs.set('cdoc_gate', {
      id: 'cdoc_gate',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Gate.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: written.sizeBytes,
      content_sha256: written.sha256,
      storage_key: 'owner-1/cdoc_gate_v1',
      doc_version: 1,
      save_seq: 0,
      created_at: 1,
      updated_at: 1,
      last_opened_at: null,
    });

    const app = buildApp(makeEnv(mem.db, { OFFICE_ENGINE: 'none', ONLYOFFICE_ENABLED: 'false' }), { cloudDocStorage: storage });

    // Stage A (wopi_db_locks_ready=false): ALL persistent HTTP writes under OFFICE_ENGINE=none must return 503 ai_writes_draining_legacy_locks
    const stageAOps = await app.request('/api/cloud-docs/cdoc_gate/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'a' } }] }),
    });
    expect(stageAOps.status).toBe(503);
    expect(await stageAOps.json()).toEqual({ error: CLOUD_DOC_ERROR_CODES.AI_WRITES_DRAINING });

    const stageAContent = await app.request('/api/cloud-docs/cdoc_gate/content', {
      method: 'PUT',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'updated' }),
    });
    expect(stageAContent.status).toBe(503);

    const f1 = new FormData();
    f1.append('file', new Blob([initialBytes]), 'Gate.docx');
    const stageAFile = await app.request('/api/cloud-docs/cdoc_gate/file', {
      method: 'PUT',
      headers: bearer('owner-1'),
      body: f1,
    });
    expect(stageAFile.status).toBe(503);

    const stageABuilder = await app.request('/api/cloud-docs/cdoc_gate/docbuilder', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ script: 'builder.OpenFile("{{INPUT_URL}}");\nbuilder.SaveFile("docx","Gate.docx");\nbuilder.CloseFile();', save: true }),
    });
    expect(stageABuilder.status).toBe(503);

    // Enable Stage-B DB locks, disable AI env flag -> /ops still 503 while PUT /file succeeds!
    mem.setWopiDbLocksReady(true);
    const noAiApp = buildApp(makeEnv(mem.db, { OFFICE_ENGINE: 'none', CLOUD_DOC_AI_WRITES_ENABLED: 'false' }), { cloudDocStorage: storage });
    for (const flag of ['false', ' FALSE ', '0']) {
      const disabledApp = buildApp(makeEnv(mem.db, { OFFICE_ENGINE: 'none', CLOUD_DOC_AI_WRITES_ENABLED: flag }), { cloudDocStorage: storage });
      const response = await disabledApp.request('/api/cloud-docs/cdoc_gate/ops', {
        method: 'POST',
        headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'b' } }] }),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: CLOUD_DOC_ERROR_CODES.AI_WRITES_DRAINING });
    }

    const f2 = new FormData();
    f2.append('file', new Blob([initialBytes]), 'Gate.docx');
    const okManualFile = await noAiApp.request('/api/cloud-docs/cdoc_gate/file', {
      method: 'PUT',
      headers: bearer('owner-1'),
      body: f2,
    });
    expect(okManualFile.status).toBe(200);
    expect(mem.docs.get('cdoc_gate')!.doc_version).toBe(2);
    const okManualContent = await noAiApp.request('/api/cloud-docs/cdoc_gate/content', {
      method: 'PUT',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'manual edit' }),
    });
    expect(okManualContent.status).toBe(200);
    expect(mem.docs.get('cdoc_gate')!.doc_version).toBe(3);

    // Reject validateAfter: false on REST /ops
    const rejectSkipValidate = await app.request('/api/cloud-docs/cdoc_gate/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        validateAfter: false,
        ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'bad' } }],
      }),
    });
    expect(rejectSkipValidate.status).toBe(400);

    // Valid batch output whose post-validate fails MUST NOT commit version or storage_key
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-oc-validate-'));
    try {
      const fakeBin = path.join(fakeDir, 'officecli-fail-val.sh');
      fs.writeFileSync(
        fakeBin,
        [
          '#!/usr/bin/env sh',
          'if [ "$1" = "batch" ]; then cat >/dev/null; echo \'{"success":true,"data":{"summary":{"succeeded":1}}}\'; exit 0; fi',
          'if [ "$1" = "validate" ]; then echo \'{"success":false,"data":{"count":1}}\'; exit 1; fi',
          'exit 1',
        ].join('\n'),
        { mode: 0o755 },
      );
      process.env.OFFICECLI_BIN = fakeBin;
      const beforeDoc = { ...mem.docs.get('cdoc_gate')! };
      const valFailRes = await app.request('/api/cloud-docs/cdoc_gate/ops', {
        method: 'POST',
        headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'bad-oo' } }],
        }),
      });
      expect(valFailRes.status).toBe(422);
      expect(mem.docs.get('cdoc_gate')!.doc_version).toBe(beforeDoc.doc_version);
      expect(mem.docs.get('cdoc_gate')!.storage_key).toBe(beforeDoc.storage_key);
    } finally {
      delete process.env.OFFICECLI_BIN;
      if (PORTABLE_OFFICECLI_BIN) process.env.OFFICECLI_BIN = PORTABLE_OFFICECLI_BIN;
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!PORTABLE_OFFICECLI_BIN)('P0-2: Stage-A/B drain gate, CommandService tri-state, active session 409, stale_document_key, OFFICE_ENGINE=none, and viewer/editor ACL', async () => {
    const mem = createConcurrencyTestDb();
    const initialBytes = await buildBlankDocumentBytes('.docx');
    const written = await storage.write('owner-1/cdoc_p1_v1', initialBytes);
    mem.docs.set('cdoc_p1', {
      id: 'cdoc_p1',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Spec.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: written.sizeBytes,
      content_sha256: written.sha256,
      storage_key: 'owner-1/cdoc_p1_v1',
      doc_version: 1,
      save_seq: 0,
      created_at: 1,
      updated_at: 1,
      last_opened_at: null,
    });
    // Share as viewer to Bob initially
    mem.shares.set('cs_bob', {
      id: 'cs_bob',
      target_kind: 'doc',
      target_id: 'cdoc_p1',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'user-bob',
      role: 'viewer',
      allow_download: true,
      created_by: 'owner-1',
      created_at: 1,
      updated_at: 1,
      revoked_at: null,
    });

    let cmdServiceBody: unknown = { error: 1 };
    let cmdServiceStatus = 200;
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/coauthoring/CommandService.ashx')) {
        return new Response(JSON.stringify(cmdServiceBody), { status: cmdServiceStatus });
      }
      return origFetch(input, init);
    });

    const app = buildApp(makeEnv(mem.db), { cloudDocStorage: storage });

    // 1. Viewer can inspect, cannot ops
    const bobInspect = await app.request('/api/cloud-docs/cdoc_p1/inspect', {
      method: 'POST',
      headers: { ...bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'summary' }),
    });
    expect(bobInspect.status).toBe(200);

    const bobOps = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('user-bob'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'no' } }] }),
    });
    expect(bobOps.status).toBe(403);

    // 2. Stage-A (wopi_db_locks_ready=false): POST /ops refuses 503 while legacy PUT /content works
    const stageAOps = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'a' } }] }),
    });
    expect(stageAOps.status).toBe(503);
    expect((await stageAOps.json()).error).toBe(CLOUD_DOC_ERROR_CODES.AI_WRITES_DRAINING);

    // 3. Stage-B enabled: test CommandService tri-state failures & room_empty vs active users
    mem.setWopiDbLocksReady(true);

    // error: 0 with active user -> 409 editor_session_active
    cmdServiceBody = { error: 0, users: ['alice'] };
    const blockedUsersRes = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'x' } }] }),
    });
    expect(blockedUsersRes.status).toBe(409);
    expect((await blockedUsersRes.json()).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);

    // HTTP 500 or error: 6 -> 409 editor_session_active
    cmdServiceBody = { error: 6 };
    const blockedErr6Res = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'x' } }] }),
    });
    expect(blockedErr6Res.status).toBe(409);
    cmdServiceStatus = 500;
    const blockedHttp500Res = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'x' } }] }),
    });
    expect(blockedHttp500Res.status).toBe(409);

    // room_empty (error: 0, users: []) with 0 DB sessions -> allows ops write cleanly!
    cmdServiceStatus = 200;
    cmdServiceBody = { error: 0, users: [] };
    const okOps = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: 1,
        ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'Phase1 Committed Paragraph' } }],
      }),
    });
    expect(okOps.status).toBe(200);
    const opsPayload = (await okOps.json()) as { doc: { docVersion: number }; syncMode: string };
    expect(opsPayload.syncMode).toBe('phase1_batch');
    expect(opsPayload.doc.docVersion).toBe(2);

    // /doc-state returns authoritative v2 state + sha256
    const stateRes = await app.request('/api/cloud-docs/cdoc_p1/doc-state', { headers: bearer('owner-1') });
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toEqual({
      docVersion: 2,
      saveSeq: 0,
      contentSha256: mem.docs.get('cdoc_p1')!.content_sha256,
    });

    // 4. Cross-pod editor open admits session -> blocks PUT /file and POST /ops -> stale file/:token after ops fails 409
    cmdServiceBody = { error: 1 };
    const cfgRes = await app.request('/api/cloud-docs/cdoc_p1/onlyoffice/config?mode=edit', { headers: bearer('owner-1') });
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as {
      editorSessionKey: string;
      config: { document: { url: string }; editorConfig: { callbackUrl: string } };
    };
    expect(mem.editorSessions.size).toBe(1);

    // While editor session admitted, PUT /file must return 409 editor_session_active
    const form = new FormData();
    form.append('file', new Blob([initialBytes]), 'Spec.docx');
    const blockedPutFile = await app.request('/api/cloud-docs/cdoc_p1/file', {
      method: 'PUT',
      headers: bearer('owner-1'),
      body: form,
    });
    expect(blockedPutFile.status).toBe(409);
    expect((await blockedPutFile.json()).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);

    // Close session via ONLYOFFICE status=4 -> unblocks -> run /ops bumping docVersion 2 -> 3
    const cbJwt4 = signJwt({ status: 4, key: cfgJson.editorSessionKey }, OO_SECRET, 300);
    const cb4Res = await app.request(new URL(cfgJson.config.editorConfig.callbackUrl).pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cbJwt4 }),
    });
    expect(cb4Res.status).toBe(200);

    const opsV3 = await app.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: 2,
        ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'Bump to v3' } }],
      }),
    });
    expect(opsV3.status).toBe(200);

    // Old /onlyoffice/file/:token (v2) fetched after ops (v3) MUST return 409 stale_document_key
    const staleFetch = await app.request(new URL(cfgJson.config.document.url).pathname);
    expect(staleFetch.status).toBe(409);
    expect((await staleFetch.json()).error).toBe(CLOUD_DOC_ERROR_CODES.STALE_DOCUMENT_KEY);

    // 5. OFFICE_ENGINE=none skips CommandService while STILL enforcing active WOPI locks
    const noneApp = buildApp(makeEnv(mem.db, { OFFICE_ENGINE: 'none', ONLYOFFICE_ENABLED: 'false' }), { cloudDocStorage: storage });
    mem.wopiLocks.set('cd_cdoc_p1', {
      file_id: 'cd_cdoc_p1',
      doc_id: 'cdoc_p1',
      lock_id: 'wopi-lock',
      base_version: 3,
      expires_at: Date.now() + 60_000,
      updated_at: Date.now(),
    });
    const blockedUnderNone = await noneApp.request('/api/cloud-docs/cdoc_p1/ops', {
      method: 'POST',
      headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'locked' } }] }),
    });
    expect(blockedUnderNone.status).toBe(409);
    expect((await blockedUnderNone.json()).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);
  }, 30_000);

  it('P0-3: L1 WebSocket live ACL 4003 revocation, ws.close never clears editor sessions, doc.resync, and /onlyoffice/doc-state coalesce', async () => {
    const mem = createConcurrencyTestDb();
    const written = await storage.write('owner-1/cdoc_ws_v1', Buffer.from('PK\x03\x04hello'));
    mem.docs.set('cdoc_ws', {
      id: 'cdoc_ws',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Live.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: written.sizeBytes,
      content_sha256: written.sha256,
      storage_key: 'owner-1/cdoc_ws_v1',
      doc_version: 1,
      save_seq: 0,
      created_at: 1,
      updated_at: 1,
      last_opened_at: null,
    });
    mem.shares.set('cs_ws_bob', {
      id: 'cs_ws_bob',
      target_kind: 'doc',
      target_id: 'cdoc_ws',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'user-bob',
      role: 'viewer',
      allow_download: true,
      created_by: 'owner-1',
      created_at: 1,
      updated_at: 1,
      revoked_at: null,
    });
    mem.documentShares.set('ds_ws_ext', {
      id: 'ds_ws_ext',
      server_id: 'srv-1',
      target_kind: 'file',
      target_path: '/work/doc.docx',
      share_mode: 'external_link',
      target_user_id: '',
      role: 'viewer',
      allow_download: true,
      expires_at: null,
      revoked_at: null,
      redeemed_by_user_id: null,
      share_token_hash: sha256Hex('secret-share-xyz'),
    });
    mem.editorSessions.set('cdoc_ws:k1:sess-keep', {
      doc_id: 'cdoc_ws',
      session_key: 'k1',
      session_id: 'sess-keep',
      engine: 'onlyoffice',
      status: 'room_active',
      policy_v: 1,
      expires_at: Date.now() + 60_000,
      last_seen_at: Date.now(),
    });

    const daemonWs = new EventEmitter();
    let statCalls = 0;
    const fakeBridge = {
      daemonWs,
      sendToDaemon: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'fs.read' && msg.statOnly === true) {
          statCalls += 1;
          queueMicrotask(() => {
            daemonWs.emit('message', JSON.stringify({
              type: 'fs.read_response',
              requestId: msg.requestId,
              status: 'ok',
              size: 55,
              mtime: 1700000001000,
              ...(msg.includeSha256 ? { sha256: 'abc123sha256' } : {}),
            }));
          });
        }
      }),
      isDaemonConnected: () => true,
      hasDaemonCapability: () => true,
    };
    vi.spyOn(WsBridge, 'get').mockReturnValue(fakeBridge as unknown as WsBridge);
    vi.spyOn(WsBridge, 'find').mockReturnValue(fakeBridge as unknown as WsBridge);

    const env = makeEnv(mem.db);
    const app = buildApp(env, { cloudDocStorage: storage });
    const httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as http.Server;
    setupWebSocketUpgrade(httpServer, env);

    try {
      await new Promise<void>((r) => {
        if (httpServer.listening) r();
        else httpServer.once('listening', () => r());
      });
      const port = (httpServer.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const wsBase = `ws://127.0.0.1:${port}`;

      // 1. /api/onlyoffice/doc-state coalesces concurrent requests within 250ms
      const [s1, s2] = await Promise.all([
        fetch(`${baseUrl}/api/onlyoffice/doc-state?serverId=srv-1&path=${encodeURIComponent('/work/doc.docx')}`, { headers: bearer('owner-1') }),
        fetch(`${baseUrl}/api/onlyoffice/doc-state?serverId=srv-1&path=${encodeURIComponent('/work/doc.docx')}`, { headers: bearer('owner-1') }),
      ]);
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);
      expect((await s1.json()).contentSha256).toBe('abc123sha256');
      expect(statCalls).toBe(1);

      // 2. GlobalTaskHub cloud_doc subscription: subscribe ACK, live update, ws.close preserves editorSessions, share revoke sends per-doc CLOUD_DOC_ACCESS_CHANGED without closing shared WS
      const gtRes = await fetch(`${baseUrl}${GLOBAL_TASK_TICKET_PATH}`, { method: 'POST', headers: bearer('user-bob') });
      expect(gtRes.status).toBe(200);
      const { ticket: gtTicket } = (await gtRes.json()) as { ticket: string };
      const gtFrames: Array<Record<string, unknown>> = [];
      const gtWs = new WebSocket(`${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicket)}`, {
        origin: 'https://app.im.codes',
      });
      gtWs.on('error', () => {});
      const gtClosePromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
        gtWs.on('close', (code, reason) => resolveClose({ code, reason: reason.toString() }));
      });
      await new Promise<void>((resolveOpen, rejectOpen) => {
        gtWs.once('open', () => resolveOpen());
        gtWs.once('unexpected-response', (_req, res) => rejectOpen(new Error(`gtWs unexpected HTTP ${res.statusCode}`)));
      });
      gtWs.on('message', (data) => {
        try { gtFrames.push(JSON.parse(String(data)) as Record<string, unknown>); } catch { /* ignore */ }
      });

      gtWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'cdoc_ws', editorGeneration: 1 }));
      await vi.waitFor(() => {
        expect(gtFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK)).toBe(true);
        expect(mem.liveSockets.size).toBe(1);
      });

      // PG reconnect doc.resync reaches subscribed sockets cleanly AFTER live ACL verification
      await globalTaskHub.broadcastDocResync(mem.db);
      await vi.waitFor(() => {
        expect(gtFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC)).toBe(true);
      });

      // If Bob's share was revoked before PG reconnect, broadcastDocResync MUST emit CLOUD_DOC_ACCESS_CHANGED without closing shared WS or sending extra DOC_RESYNC!
      const resyncCountBeforeRevoke = gtFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length;
      mem.shares.get('cs_ws_bob')!.revoked_at = Date.now();
      await globalTaskHub.broadcastDocResync(mem.db);
      await vi.waitFor(() => {
        expect(gtFrames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === 'cdoc_ws'
          && f.allowed === false
          && f.reason === 'share_revoked',
        )).toBe(true);
      });
      expect(gtWs.readyState).toBe(WebSocket.OPEN);
      expect(gtFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length).toBe(resyncCountBeforeRevoke);
      gtWs.close();
      await gtClosePromise;

      // Re-open Bob's GlobalTaskHub socket with restored share to test notifyCloudDocUpdated live ACL revocation too
      mem.shares.get('cs_ws_bob')!.revoked_at = null;
      const gtResBob2 = await fetch(`${baseUrl}${GLOBAL_TASK_TICKET_PATH}`, { method: 'POST', headers: bearer('user-bob') });
      const { ticket: gtTicketBob2 } = (await gtResBob2.json()) as { ticket: string };
      const gtWs2Frames: Array<Record<string, unknown>> = [];
      const gtWs2 = new WebSocket(`${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicketBob2)}`, {
        origin: 'https://app.im.codes',
      });
      gtWs2.on('error', () => {});
      const gt2ClosePromise = new Promise<{ code: number; reason: string }>((resolveClose) => {
        gtWs2.on('close', (code, reason) => resolveClose({ code, reason: reason.toString() }));
      });
      await new Promise<void>((resolveOpen, rejectOpen) => {
        gtWs2.once('open', () => resolveOpen());
        gtWs2.once('unexpected-response', (_req, res) => rejectOpen(new Error(`gtWs2 unexpected HTTP ${res.statusCode}`)));
      });
      gtWs2.on('message', (d) => {
        try { gtWs2Frames.push(JSON.parse(String(d)) as Record<string, unknown>); } catch { /* ignore */ }
      });
      gtWs2.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'cdoc_ws', editorGeneration: 1 }));
      await vi.waitFor(() => expect(gtWs2Frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK)).toBe(true));

      // ws.close on a separate socket NEVER deletes cloud_doc_editor_sessions!
      const gtRes2 = await fetch(`${baseUrl}${GLOBAL_TASK_TICKET_PATH}`, { method: 'POST', headers: bearer('owner-1') });
      expect(gtRes2.status).toBe(200);
      const { ticket: gtTicket2 } = (await gtRes2.json()) as { ticket: string };
      const ownerWs = new WebSocket(`${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicket2)}`, {
        origin: 'https://app.im.codes',
      });
      ownerWs.on('error', () => {});
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ownerWs.once('open', () => resolveOpen());
        ownerWs.once('unexpected-response', (_req, res) => rejectOpen(new Error(`ownerWs unexpected HTTP ${res.statusCode}`)));
      });
      ownerWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'cdoc_ws', editorGeneration: 1 }));
      await vi.waitFor(() => expect(mem.liveSockets.size).toBe(2));
      ownerWs.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(mem.editorSessions.has('cdoc_ws:k1:sess-keep')).toBe(true);

      // Revoke Bob's cloud_doc share -> outbound cloud_doc.updated sends per-doc CLOUD_DOC_ACCESS_CHANGED without closing WS or leaking CLOUD_DOC_UPDATED
      mem.shares.get('cs_ws_bob')!.revoked_at = Date.now();
      await globalTaskHub.notifyCloudDocUpdated(mem.db, {
        docId: 'cdoc_ws',
        docVersion: 2,
        saveSeq: 0,
        contentSha256: 'deadbeef',
      });
      await vi.waitFor(() => {
        expect(gtWs2Frames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === 'cdoc_ws'
          && f.allowed === false
          && f.reason === 'share_revoked',
        )).toBe(true);
      });
      expect(gtWs2.readyState).toBe(WebSocket.OPEN);
      expect(gtWs2Frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED)).toBe(false);
      gtWs2.close();
      await gt2ClosePromise;

      // 3. Dedicated /api/onlyoffice/doc-ws opaque ticket carries ZERO raw share/device tokens in URL, is single-use, and live revocation closes 4003
      const docTicketRes = await fetch(`${baseUrl}/api/onlyoffice/doc-ws-ticket`, {
        method: 'POST',
        headers: { ...bearer('user-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: 'srv-1', path: '/work/doc.docx', shareToken: 'secret-share-xyz', deviceToken: 'secret-device-abc' }),
      });
      expect(docTicketRes.status).toBe(200);
      const { ticket: docTicket } = (await docTicketRes.json()) as { ticket: string };
      expect(docTicket.includes('.')).toBe(false);
      const docWsUrl = `${wsBase}/api/onlyoffice/doc-ws?ticket=${encodeURIComponent(docTicket)}`;
      expect(docWsUrl).not.toContain('secret-share-xyz');
      expect(docWsUrl).not.toContain('secret-device-abc');

      const docWs = new WebSocket(docWsUrl, { origin: 'https://app.im.codes' });
      docWs.on('error', () => {});
      const docClosedPromise = new Promise<{ code: number; reason: string }>((r) => {
        docWs.on('close', (code, reason) => r({ code, reason: reason.toString() }));
      });
      const firstFramePromise = new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        docWs.once('message', (d) => resolveMsg(JSON.parse(String(d)) as Record<string, unknown>));
        docWs.once('unexpected-response', (_req, res) => rejectMsg(new Error(`docWs unexpected HTTP ${res.statusCode}`)));
        docWs.once('close', (code) => rejectMsg(new Error(`docWs closed before open frame: ${code}`)));
      });
      expect((await firstFramePromise).type).toBe(GLOBAL_TASK_MODE_MSG.DOC_WS_OPEN);

      // Replay of same ticket must fail 401
      const replayFail = await new Promise<boolean>((resolveReplay) => {
        const dup = new WebSocket(docWsUrl, { origin: 'https://app.im.codes' });
        dup.on('unexpected-response', (_req, res) => resolveReplay(res.statusCode === 401));
        dup.on('error', () => resolveReplay(true));
      });
      expect(replayFail).toBe(true);

      // Revoke external share -> outbound notifyServerDocUpdated closes docWs with 4003 share_revoked
      mem.documentShares.get('ds_ws_ext')!.revoked_at = Date.now();
      await globalTaskHub.notifyServerDocUpdated(mem.db, 'srv-1', '/work/doc.docx');
      expect((await docClosedPromise).code).toBe(4003);
    } finally {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    }
  }, 15_000);

  it('P0-3b: HTTP /inspect enforces <= 512 KiB encoded UTF-8 JSON envelope across text escaping, JSON fallback, UTF-8 boundaries, small structured types, and bounded 422 errors', async () => {
    const mem = createConcurrencyTestDb();
    const initialBytes = await buildBlankDocumentBytes('.docx');
    const written = await storage.write('owner-1/cdoc_bounds_v1', initialBytes);
    mem.docs.set('cdoc_bounds', {
      id: 'cdoc_bounds',
      user_id: 'owner-1',
      folder_id: null,
      name: 'Bounds.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: written.sizeBytes,
      content_sha256: written.sha256,
      storage_key: 'owner-1/cdoc_bounds_v1',
      doc_version: 1,
      save_seq: 0,
      created_at: 1,
      updated_at: 1,
      last_opened_at: null,
    });

    const app = buildApp(makeEnv(mem.db), { cloudDocStorage: storage });
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-oc-bounds-'));
    const shellEscape = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`;
    const writeFakeBin = (filename: string, body: string) => {
      const scriptPath = path.join(fakeDir, `impl-${filename}`);
      fs.writeFileSync(scriptPath, `${body}\n`, { mode: 0o644 });
      const binPath = path.join(fakeDir, filename);
      fs.writeFileSync(
        binPath,
        `#!/bin/sh\nexec ${shellEscape(process.execPath)} ${shellEscape(scriptPath)} "$@"\n`,
        { mode: 0o755 },
      );
      return binPath;
    };

    const prevBin = process.env.OFFICECLI_BIN;
    try {
      // 1. Escaped quotes/newlines plain text of 524,288 raw bytes must still produce HTTP JSON <= 512 KiB
      process.env.OFFICECLI_BIN = writeFakeBin(
        'oc-text-escaped.mjs',
        `const chunk = '"\\n\\\\'.repeat(180000).slice(0, 524288); process.stdout.write(chunk);`,
      );
      const textRes = await app.request('/api/cloud-docs/cdoc_bounds/inspect', {
        method: 'POST',
        headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'view_text' }),
      });
      expect(textRes.status).toBe(200);
      const textRaw = await textRes.text();
      expect(Buffer.byteLength(textRaw, 'utf8')).toBeLessThanOrEqual(512 * 1024);
      const textBody = JSON.parse(textRaw) as { ok: boolean; truncated: boolean; data: unknown };
      expect(textBody.ok).toBe(true);
      expect(textBody.truncated).toBe(true);
      expect(typeof textBody.data).toBe('string');

      // 2. Oversized structured JSON with multi-byte emoji & quotes falls back cleanly without breaking surrogate pairs
      process.env.OFFICECLI_BIN = writeFakeBin(
        'oc-json-oversized.mjs',
        `process.stdout.write(JSON.stringify({ success: true, data: { text: '😀"\\n'.repeat(120000) } }));`,
      );
      const bigJsonRes = await app.request('/api/cloud-docs/cdoc_bounds/inspect', {
        method: 'POST',
        headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'get', path: '/' }),
      });
      expect(bigJsonRes.status).toBe(200);
      const bigJsonRaw = await bigJsonRes.text();
      expect(Buffer.byteLength(bigJsonRaw, 'utf8')).toBeLessThanOrEqual(512 * 1024);
      const bigJsonBody = JSON.parse(bigJsonRaw) as { ok: boolean; truncated: boolean; data: unknown };
      expect(bigJsonBody.ok).toBe(true);
      expect(bigJsonBody.truncated).toBe(true);
      expect(typeof bigJsonBody.data).toBe('string');
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(bigJsonBody.data as string)).toBe(false);

      // 3. Small structured JSON preserves original JS object shape & truncated: false
      process.env.OFFICECLI_BIN = writeFakeBin(
        'oc-json-small.mjs',
        `process.stdout.write(JSON.stringify({ success: true, data: { kind: 'p', runs: [{ text: 'hi' }] } }));`,
      );
      const smallJsonRes = await app.request('/api/cloud-docs/cdoc_bounds/inspect', {
        method: 'POST',
        headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'get', path: '/' }),
      });
      expect(smallJsonRes.status).toBe(200);
      const smallJsonBody = JSON.parse(await smallJsonRes.text()) as { ok: boolean; truncated: boolean; data: unknown };
      expect(smallJsonBody.ok).toBe(true);
      expect(smallJsonBody.truncated).toBe(false);
      expect(smallJsonBody.data).toEqual({ kind: 'p', runs: [{ text: 'hi' }] });

      // 4. Oversized CLI failure diagnostics on inspect return 422 bounded to <= 4 KiB detail
      process.env.OFFICECLI_BIN = writeFakeBin(
        'oc-err-oversized.mjs',
        `process.stderr.write('E'.repeat(50000)); process.exit(1);`,
      );
      const errRes = await app.request('/api/cloud-docs/cdoc_bounds/inspect', {
        method: 'POST',
        headers: { ...bearer('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'validate' }),
      });
      expect(errRes.status).toBe(422);
      const errRaw = await errRes.text();
      expect(Buffer.byteLength(errRaw, 'utf8')).toBeLessThanOrEqual(512 * 1024);
      const errBody = JSON.parse(errRaw) as { error: string; message: string };
      expect(errBody.error).toBe(CLOUD_DOC_ERROR_CODES.OFFICECLI_FAILED);
      expect(Buffer.byteLength(errBody.message, 'utf8')).toBeLessThanOrEqual(4096);
    } finally {
      if (prevBin === undefined) delete process.env.OFFICECLI_BIN;
      else process.env.OFFICECLI_BIN = prevBin;
      fs.rmSync(fakeDir, { recursive: true, force: true });
    }
  });
});
