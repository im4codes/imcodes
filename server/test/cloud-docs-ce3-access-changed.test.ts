import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { Database } from '../src/db/client.js';
import type { CloudDocRow, CloudDocShareRow } from '../src/db/cloud-docs.js';
import type { Env } from '../src/env.js';
import { buildApp, setupWebSocketUpgrade } from '../src/index.js';
import { buildBlankDocumentBytes } from '../src/routes/onlyoffice.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { signCloudDocEditorSessionToken } from '../src/services/cloud-doc-live-ops.js';
import {
  CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS,
  CLOUD_DOC_ACCESS_REVALIDATE_MAX_INTERVAL_MS,
  globalTaskHub,
  GlobalTaskHub,
} from '../src/services/global-task-hub.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
} from '../../shared/global-task-mode.js';

const JWT_KEY = 'ce3-access-changed-jwt-signing-key-32ch!';

function createCe3TestDb() {
  const users = new Map([
    ['u-owner', { id: 'u-owner', username: 'alice', display_name: 'Alice', status: 'active', sessions_valid_after: 0, password_must_change: false, is_admin: false }],
    ['u-bob', { id: 'u-bob', username: 'bob', display_name: 'Bob', status: 'active', sessions_valid_after: 0, password_must_change: false, is_admin: false }],
  ]);

  const docs = new Map<string, CloudDocRow>([
    ['doc_a', {
      id: 'doc_a',
      user_id: 'u-owner',
      folder_id: null,
      name: 'DocA.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: 100,
      content_sha256: 'sha-a',
      storage_key: 'u-owner/doc_a_v1',
      doc_version: 3,
      save_seq: 1,
      ai_index_mode: 'default',
      ai_summary: '',
      ai_summary_source: 'none',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    }],
    ['doc_b', {
      id: 'doc_b',
      user_id: 'u-owner',
      folder_id: null,
      name: 'DocB.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: 200,
      content_sha256: 'sha-b',
      storage_key: 'u-owner/doc_b_v1',
      doc_version: 5,
      save_seq: 2,
      ai_index_mode: 'default',
      ai_summary: '',
      ai_summary_source: 'none',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    }],
    ['doc_throw', {
      id: 'doc_throw',
      user_id: 'u-owner',
      folder_id: null,
      name: 'DocThrow.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: 100,
      content_sha256: 'sha-t',
      storage_key: 'u-owner/doc_throw_v1',
      doc_version: 1,
      save_seq: 0,
      ai_index_mode: 'default',
      ai_summary: '',
      ai_summary_source: 'none',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    }],
    ['doc_blocked', {
      id: 'doc_blocked',
      user_id: 'u-owner',
      folder_id: null,
      name: 'DocBlocked.docx',
      ext: '.docx',
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size_bytes: 100,
      content_sha256: 'sha-blk',
      storage_key: 'u-owner/doc_blocked_v1',
      doc_version: 1,
      save_seq: 0,
      ai_index_mode: 'default',
      ai_summary: '',
      ai_summary_source: 'none',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
    }],
  ]);

  const shares = new Map<string, CloudDocShareRow>([
    ['cs_a', {
      id: 'cs_a',
      target_kind: 'doc',
      target_id: 'doc_a',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'u-bob',
      role: 'editor',
      allow_download: true,
      created_by: 'u-owner',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    }],
    ['cs_b', {
      id: 'cs_b',
      target_kind: 'doc',
      target_id: 'doc_b',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'u-bob',
      role: 'editor',
      allow_download: true,
      created_by: 'u-owner',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    }],
    ['cs_throw', {
      id: 'cs_throw',
      target_kind: 'doc',
      target_id: 'doc_throw',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'u-bob',
      role: 'editor',
      allow_download: true,
      created_by: 'u-owner',
      created_at: 1000,
      updated_at: 1000,
      revoked_at: null,
    }],
    ['cs_blocked', {
      id: 'cs_blocked',
      target_kind: 'doc',
      target_id: 'doc_blocked',
      share_mode: 'user',
      target_team_id: null,
      target_user_id: 'u-bob',
      role: 'editor',
      allow_download: true,
      created_by: 'u-owner',
      created_at: 1000,
      updated_at: 1000,
      last_opened_at: null,
      revoked_at: null,
    } as unknown as CloudDocShareRow],
  ]);

  const editorSessions = new Map<string, {
    doc_id: string;
    session_key: string;
    session_id: string;
    engine: string;
    status: string;
    room_id: string | null;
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
    mode: string | null;
    editor_generation: number;
    editor_session_key: string | null;
    editor_room_id: string | null;
  }>();

  const pgNotifies: Array<{ channel: string; payload: string }> = [];
  let editorSessionBarrier: Promise<void> | null = null;
  let throwOnDocSharesId: string | null = null;
  let upsertHook: ((docId: string, inTx: boolean) => Promise<void>) | null = null;
  let txCommits = 0;
  let txRollbacks = 0;
  const committedEditDocs = new Set<string>();

  type LiveSocketRow = {
    doc_id: string;
    pod_id: string;
    conn_id: string;
    user_id: string;
    role: string;
    mode: string | null;
    editor_generation: number;
    editor_session_key: string | null;
    editor_room_id: string | null;
  };

  function makeDbHandle(
    targetLiveSockets: Map<string, LiveSocketRow>,
    inTx: boolean,
    txDelta?: Map<string, LiveSocketRow | null>,
  ): Database {
    return {
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        if (inTx) return fn(makeDbHandle(targetLiveSockets, true, txDelta));
        const staged = new Map(targetLiveSockets);
        const delta = new Map<string, LiveSocketRow | null>();
        const txHandle = makeDbHandle(staged, true, delta);
        try {
          const result = await fn(txHandle);
          for (const [k, v] of delta) {
            if (v === null) {
              targetLiveSockets.delete(k);
            } else {
              targetLiveSockets.set(k, v);
              if (v.mode === 'edit') committedEditDocs.add(v.doc_id);
            }
          }
          txCommits += 1;
          return result;
        } catch (err) {
          txRollbacks += 1;
          throw err;
        }
      },
      async query<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM team_members')) return [] as T[];
        if (s.includes('FROM teams t JOIN team_members')) return [] as T[];
        if (s.includes('FROM cloud_doc_shares') && s.includes('target_kind = $1 AND target_id = $2')) {
          const [kind, id] = params as [string, string];
          if (throwOnDocSharesId && id === throwOnDocSharesId) {
            throw new Error(`injected share lookup failure for ${id}`);
          }
          return [...shares.values()].filter((r) => r.revoked_at === null && r.target_kind === kind && r.target_id === id) as unknown as T[];
        }
        if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1')) {
          const [docId, now] = params as [string, number];
          return [...editorSessions.values()].filter((r) => r.doc_id === docId && r.status !== 'closed' && Number(r.expires_at) > now) as unknown as T[];
        }
        if (s.includes('FROM global_task_summaries') || s.includes('FROM servers')) return [] as T[];
        return [] as T[];
      },
      async queryOne<T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('FROM users WHERE id = $1')) {
          return (users.get(params[0] as string) ?? null) as unknown as T | null;
        }
        if (s.includes('FROM cloud_docs') && s.includes('WHERE id = $1')) {
          const d = docs.get(params[0] as string);
          return (d ? { ...d } : null) as unknown as T | null;
        }
        if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2 AND session_id = $3')) {
          if (editorSessionBarrier) {
            await editorSessionBarrier;
          }
          const [docId, sessionKey, sessionId] = params as [string, string, string];
          const row = editorSessions.get(`${docId}:${sessionKey}:${sessionId}`);
          return (row ? { ...row } : null) as unknown as T | null;
        }
        if (s.startsWith('SELECT wopi_db_locks_ready FROM cloud_doc_rollout_state')) {
          return { wopi_db_locks_ready: true } as unknown as T;
        }
        if (s.startsWith('UPDATE cloud_docs SET storage_key = $1')) {
          const [storage_key, size_bytes, content_sha256, doc_version, updated_at, id, _userId, expectedVersion, save_seq] =
            params as [string, number, string, number, number, string, string, number, number];
          const row = docs.get(id);
          if (!row || Number(row.doc_version) !== expectedVersion) return null;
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
      async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT pg_notify($1, $2)')) {
          pgNotifies.push({ channel: String(params[0]), payload: String(params[1]) });
          return { changes: 0 };
        }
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
        if (s.includes('INSERT INTO cloud_doc_live_sockets')) {
          const [docId, podId, connId, userId, role, gen, key, roomId, _engine, mode] = params as [
            string, string, string, string, string, number, string | null, string | null, string | null, string | null,
          ];
          const k = `${podId}:${connId}:${docId}`;
          const row: LiveSocketRow = {
            doc_id: docId,
            pod_id: podId,
            conn_id: connId,
            user_id: userId,
            role,
            mode,
            editor_generation: gen,
            editor_session_key: key,
            editor_room_id: roomId,
          };
          targetLiveSockets.set(k, row);
          txDelta?.set(k, row);
          if (!inTx && mode === 'edit') {
            committedEditDocs.add(docId);
          }
          if (upsertHook) {
            await upsertHook(docId, inTx);
          }
          return { changes: 1 };
        }
        if (s.startsWith('DELETE FROM cloud_doc_live_sockets WHERE pod_id = $1 AND conn_id = $2 AND doc_id = $3')) {
          const [podId, connId, docId] = params as [string, string, string];
          const k = `${podId}:${connId}:${docId}`;
          const deleted = targetLiveSockets.delete(k);
          txDelta?.set(k, null);
          return { changes: deleted ? 1 : 0 };
        }
        if (s.startsWith('DELETE FROM cloud_doc_live_sockets WHERE pod_id = $1 AND conn_id = $2')) {
          const [podId, connId] = params as [string, string];
          let count = 0;
          for (const k of [...targetLiveSockets.keys()]) {
            if (k.startsWith(`${podId}:${connId}:`)) {
              targetLiveSockets.delete(k);
              txDelta?.set(k, null);
              count += 1;
            }
          }
          return { changes: count };
        }
        return { changes: 0 };
      },
    } as unknown as Database;
  }

  const db = makeDbHandle(liveSockets, false);

  return {
    db,
    docs,
    shares,
    editorSessions,
    liveSockets,
    pgNotifies,
    setEditorSessionBarrier: (p: Promise<void> | null) => {
      editorSessionBarrier = p;
    },
    setThrowOnDocSharesId: (docId: string | null) => {
      throwOnDocSharesId = docId;
    },
    setUpsertHook: (fn: ((docId: string, inTx: boolean) => Promise<void>) | null) => {
      upsertHook = fn;
    },
    getTxCommits: () => txCommits,
    getTxRollbacks: () => txRollbacks,
    sawCommittedModeEdit: (docId: string) => committedEditDocs.has(docId),
    clearCommittedModeEditTracking: () => committedEditDocs.clear(),
  };
}

async function openConnectedWs(hub: GlobalTaskHub, db: Database, userId = 'u-bob') {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  const addr = wss.address() as { port: number };
  wss.on('connection', (serverWs) => {
    void hub.handleConnection(serverWs, userId, db, 0);
  });

  const frames: Array<Record<string, unknown>> = [];
  const clientWs = new WebSocket(`ws://127.0.0.1:${addr.port}`);
  clientWs.on('message', (data) => {
    try {
      frames.push(JSON.parse(String(data)) as Record<string, unknown>);
    } catch {
      // ignore
    }
  });
  await once(clientWs, 'open');

  return {
    clientWs,
    frames,
    closeAll: async () => {
      try { clientWs.close(); } catch { /* ignore */ }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

describe('CE-3: Per-doc WS access_changed isolation, ACL barrier safety, bounded revalidation & reconnect/write enforcement', () => {
  it('isolates single-doc revocation & role downgrade on a multi-doc shared WS without closing WS or affecting sibling docs', async () => {
    const mem = createCe3TestDb();
    const hub = new GlobalTaskHub();
    const { clientWs, frames, closeAll } = await openConnectedWs(hub, mem.db);
    cleanups.push(async () => {
      await closeAll();
      await hub.stop();
    });

    const onClose = vi.fn();
    clientWs.on('close', onClose);

    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));

    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_a')).toBe(true);
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_b')).toBe(true);
    });

    // Downgrade ONLY doc_b
    mem.shares.get('cs_b')!.role = 'viewer';
    await hub.notifyCloudDocAccessChanged(mem.db, ['doc_b']);

    await vi.waitFor(() => {
      expect(frames.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_b'
        && f.allowed === true
        && f.role === 'viewer'
        && f.reason === 'role_downgraded',
      )).toBe(true);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(clientWs.readyState).toBe(WebSocket.OPEN);
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_b')?.mode).toBe('view');
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_a')?.mode).toBe('edit');

    // Revoke ONLY doc_b
    mem.shares.get('cs_b')!.revoked_at = Date.now();
    await hub.notifyCloudDocAccessChanged(mem.db, ['doc_b']);

    await vi.waitFor(() => {
      expect(frames.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_b'
        && f.allowed === false
        && f.reason === 'share_revoked',
      )).toBe(true);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(clientWs.readyState).toBe(WebSocket.OPEN);
    expect([...mem.liveSockets.values()].some((r) => r.doc_id === 'doc_b')).toBe(false);

    // Sibling doc_a still receives updates & resyncs cleanly
    await hub.notifyCloudDocUpdated(mem.db, {
      docId: 'doc_a',
      docVersion: 4,
      saveSeq: 0,
      contentSha256: 'sha-a-v4',
    });
    await hub.broadcastDocResync(mem.db);
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED && f.docId === 'doc_a' && f.docVersion === 4)).toBe(true);
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC)).toBe(true);
    });
  });

  it('P0 #5: barrier-verified concurrent ACL downgrade/revoke during handleDocSubscribe never writes mode="edit" while sibling doc_b ACKs cleanly', async () => {
    const mem = createCe3TestDb();
    const hub = new GlobalTaskHub();
    hub.configureCloudDocLiveOps({
      db: mem.db,
      storage: new LocalCloudDocStorage(os.tmpdir()),
      env: { JWT_SIGNING_KEY: JWT_KEY } as Env,
    });
    mem.editorSessions.set('doc_a:k-a:sess-a', {
      doc_id: 'doc_a',
      session_key: 'k-a',
      session_id: 'sess-a',
      engine: 'onlyoffice',
      status: 'room_active',
      room_id: 'room-a',
      policy_v: 1,
      expires_at: Date.now() + 60_000,
      last_seen_at: Date.now(),
    });
    const sessionTokenA = signCloudDocEditorSessionToken(
      { docId: 'doc_a', userId: 'u-bob', sessionKey: 'k-a', sessionId: 'sess-a', roomId: 'room-a' },
      JWT_KEY,
    );

    const { clientWs, frames, closeAll } = await openConnectedWs(hub, mem.db);
    cleanups.push(async () => {
      await closeAll();
      await hub.stop();
    });

    // Pause getCloudDocEditorSessionById on initial doc_a subscribe (AFTER initial ACL read saw editor!)
    let sessionLookupStarted!: () => void;
    const sessionLookupStartedPromise = new Promise<void>((r) => { sessionLookupStarted = r; });
    let releaseSessionBarrier!: () => void;
    const barrierPromise = new Promise<void>((r) => { releaseSessionBarrier = r; });

    const origQueryOne = mem.db.queryOne.bind(mem.db);
    vi.spyOn(mem.db, 'queryOne').mockImplementation(async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2 AND session_id = $3')) {
        sessionLookupStarted();
        await barrierPromise;
      }
      return origQueryOne(sql, params);
    });

    clientWs.send(JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
      docId: 'doc_a',
      mode: 'edit',
      editorGeneration: 1,
      editorSessionKey: 'k-a',
      editorSessionToken: sessionTokenA,
    }));

    // Wait until initial ACL passed and handleDocSubscribe is paused inside session query
    await sessionLookupStartedPromise;

    // Sibling doc_b (no session token barrier) subscribes cleanly even while doc_a is paused!
    clientWs.send(JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
      docId: 'doc_b',
      mode: 'edit',
      editorGeneration: 1,
    }));
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_b')).toBe(true);
    });

    // Commit ACL downgrade on doc_a + notify while initial handleDocSubscribe is still paused in session check!
    mem.shares.get('cs_a')!.role = 'viewer';
    await hub.notifyCloudDocAccessChanged(mem.db, ['doc_a']);

    // Release barrier -> post-session serialized commit MUST re-verify ACL, emit role_downgraded, and NEVER write mode='edit'!
    releaseSessionBarrier();
    await vi.waitFor(() => {
      expect(frames.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_a'
        && f.allowed === true
        && f.role === 'viewer'
        && f.reason === 'role_downgraded',
      )).toBe(true);
    });
    expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_a')).toBe(false);
    const liveA = [...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_a');
    expect(liveA?.mode).toBe('view');
    expect(liveA?.role).toBe('viewer');
    expect(liveA?.editor_room_id).toBeNull();
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_b')?.mode).toBe('edit');
  });

  it('P0 #6: chunks oversized notify batches, isolates failing neighbor docs, and detects silent downgrade within default <=60s window + rejects old editor HTTP write', async () => {
    expect(CLOUD_DOC_ACCESS_REVALIDATE_MAX_INTERVAL_MS).toBe(60_000);
    expect(CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS).toBeLessThanOrEqual(60_000);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce3-p06-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const storage = new LocalCloudDocStorage(tmpDir);
    const initialDocBytes = await buildBlankDocumentBytes('docx');
    const writtenA = await storage.write('u-owner/doc_a_v1', initialDocBytes);
    const mem = createCe3TestDb();
    mem.docs.get('doc_a')!.size_bytes = writtenA.sizeBytes;
    mem.docs.get('doc_a')!.content_sha256 = writtenA.sha256;

    const hub = new GlobalTaskHub();
    const env = {
      DATABASE_URL: 'postgres://localhost/test',
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'bot-key',
      IMCODES_CLOUD_DOCS_DIR: tmpDir,
      DB: mem.db,
    } as unknown as Env;
    const app = buildApp(env, { cloudDocStorage: storage, globalTaskHub: hub });
    const { clientWs, frames, closeAll } = await openConnectedWs(hub, mem.db);
    cleanups.push(async () => {
      await closeAll();
      await hub.stop();
    });

    // 1. Verify chunked PG NOTIFY on large docIds batch + unconditional local pod revalidation even when pgListening=true
    (hub as unknown as { pgListening: boolean }).pgListening = true;
    const hugeDocIds = Array.from({ length: 400 }, (_, i) => `doc_bulk_pad_identifier_${i}_${'x'.repeat(16)}`);
    await hub.notifyCloudDocAccessChanged(mem.db, hugeDocIds);
    expect(mem.pgNotifies.length).toBeGreaterThan(1);
    const decodedIds: string[] = [];
    for (const note of mem.pgNotifies) {
      expect(Buffer.byteLength(note.payload, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
      const parsed = JSON.parse(note.payload) as { kind: string; docIds: string[] };
      expect(parsed.kind).toBe('cloud_doc_access_changed');
      decodedIds.push(...parsed.docIds);
    }
    expect(decodedIds.length).toBe(400);

    // Subscribe doc_throw (will error on revalidation), doc_a, and doc_b on same WS
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_throw', mode: 'edit', editorGeneration: 1 }));
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK).length).toBe(3);
    });

    // 2. Activate fake timers AFTER initial WS/ACK setup, then start default periodic timer (<= 60s)
    //    with doc_throw failing and doc_a silently downgraded (NOT revoked) in DB!
    vi.useFakeTimers();
    await hub.start(undefined, mem.db);
    mem.setThrowOnDocSharesId('doc_throw');
    mem.shares.get('cs_a')!.role = 'viewer';

    await vi.advanceTimersByTimeAsync(CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS + 100);
    vi.useRealTimers();

    // Even though doc_throw threw, doc_a received role_downgraded cleanly while doc_b remained untouched!
    expect(frames.some((f) =>
      f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
      && f.docId === 'doc_a'
      && f.allowed === true
      && f.role === 'viewer'
      && f.reason === 'role_downgraded',
    )).toBe(true);
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_a')?.mode).toBe('view');
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_b')?.mode).toBe('edit');
    expect(clientWs.readyState).toBe(WebSocket.OPEN);

    // Old editor HTTP write attempt on downgraded doc_a MUST fail with 403!
    const bobToken = signJwt({ sub: 'u-bob', username: 'bob', role: 'user' }, JWT_KEY, 3600);
    const form = new FormData();
    form.append('file', new Blob([initialDocBytes]), 'DocA.docx');
    const putRes = await app.request('/api/cloud-docs/doc_a/file', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${bobToken}` },
      body: form,
    });
    expect(putRes.status).toBe(403);
  });

  it('P0 #7: real HTTP+WS disconnect, offline ACL downgrade of A, concurrent A+B resubscribe on new WS, B unaffected, and HTTP write on A returns 403', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce3-e2e-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const storage = new LocalCloudDocStorage(tmpDir);
    const initialBytes = await buildBlankDocumentBytes('docx');
    const writtenA = await storage.write('u-owner/doc_a_v1', initialBytes);
    const writtenB = await storage.write('u-owner/doc_b_v1', initialBytes);

    const mem = createCe3TestDb();
    mem.docs.get('doc_a')!.size_bytes = writtenA.sizeBytes;
    mem.docs.get('doc_a')!.content_sha256 = writtenA.sha256;
    mem.docs.get('doc_b')!.size_bytes = writtenB.sizeBytes;
    mem.docs.get('doc_b')!.content_sha256 = writtenB.sha256;

    const env = {
      DATABASE_URL: 'postgres://localhost/test',
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'bot-key',
      ALLOWED_ORIGINS: 'https://app.im.codes',
      SERVER_URL: 'https://app.im.codes',
      IMCODES_CLOUD_DOCS_DIR: tmpDir,
      DB: mem.db,
    } as unknown as Env;
    const app = buildApp(env, { cloudDocStorage: storage });
    const httpServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    setupWebSocketUpgrade(httpServer as never, env);
    await new Promise<void>((resolve) => httpServer.once('listening', resolve));
    const addr = httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const wsBase = `ws://127.0.0.1:${addr.port}`;

    cleanups.push(async () => {
      await globalTaskHub.stop();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    const bobJwt = signJwt({ sub: 'u-bob', username: 'bob', role: 'user' }, JWT_KEY, 3600);
    const bearer = { Authorization: `Bearer ${bobJwt}` };

    // 1. WS #1 connects and subscribes both doc_a and doc_b as editor; HTTP write to doc_a succeeds (200)
    const tk1Res = await fetch(`${baseUrl}${GLOBAL_TASK_TICKET_PATH}`, { method: 'POST', headers: bearer });
    expect(tk1Res.status).toBe(200);
    const { ticket: ticket1 } = (await tk1Res.json()) as { ticket: string };
    const frames1: Array<Record<string, unknown>> = [];
    const ws1 = new WebSocket(`${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket1)}`, {
      origin: 'https://app.im.codes',
    });
    ws1.on('message', (d) => frames1.push(JSON.parse(String(d)) as Record<string, unknown>));
    await once(ws1, 'open');

    ws1.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    ws1.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));
    await vi.waitFor(() => {
      expect(frames1.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_a')).toBe(true);
      expect(frames1.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_b')).toBe(true);
    });

    const okForm = new FormData();
    okForm.append('file', new Blob([initialBytes]), 'DocA.docx');
    const writeBefore = await fetch(`${baseUrl}/api/cloud-docs/doc_a/file`, {
      method: 'PUT',
      headers: bearer,
      body: okForm,
    });
    expect(writeBefore.status).toBe(200);

    // 2. Real WS disconnect -> offline downgrade doc_a (editor -> viewer), keep doc_b editor
    const ws1Closed = once(ws1, 'close');
    ws1.close();
    await ws1Closed;
    mem.shares.get('cs_a')!.role = 'viewer';

    // 3. Reconnect with WS #2 and concurrently send stale mode='edit' for doc_a + mode='edit' for doc_b
    const tk2Res = await fetch(`${baseUrl}${GLOBAL_TASK_TICKET_PATH}`, { method: 'POST', headers: bearer });
    expect(tk2Res.status).toBe(200);
    const { ticket: ticket2 } = (await tk2Res.json()) as { ticket: string };
    const frames2: Array<Record<string, unknown>> = [];
    const ws2 = new WebSocket(`${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket2)}`, {
      origin: 'https://app.im.codes',
    });
    ws2.on('message', (d) => frames2.push(JSON.parse(String(d)) as Record<string, unknown>));
    await once(ws2, 'open');

    ws2.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    ws2.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));

    await vi.waitFor(() => {
      expect(frames2.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_a'
        && f.allowed === true
        && f.role === 'viewer'
        && f.reason === 'role_downgraded',
      )).toBe(true);
      expect(frames2.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_b')).toBe(true);
    });
    expect(ws2.readyState).toBe(WebSocket.OPEN);
    expect([...mem.liveSockets.values()].filter((r) => r.doc_id === 'doc_a').every((r) => r.mode !== 'edit')).toBe(true);

    // doc_b live updates still flow normally on WS #2
    await globalTaskHub.notifyCloudDocUpdated(mem.db, {
      docId: 'doc_b',
      docVersion: 6,
      saveSeq: 0,
      contentSha256: 'sha-b-v6',
    });
    await vi.waitFor(() => {
      expect(frames2.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED && f.docId === 'doc_b' && f.docVersion === 6)).toBe(true);
    });

    // Old editor HTTP write on downgraded doc_a is rejected 403
    const deniedForm = new FormData();
    deniedForm.append('file', new Blob([initialBytes]), 'DocA.docx');
    const writeAfter = await fetch(`${baseUrl}/api/cloud-docs/doc_a/file`, {
      method: 'PUT',
      headers: bearer,
      body: deniedForm,
    });
    expect(writeAfter.status).toBe(403);

    ws2.close();
  });

  it('Round 3 P0 #2: final upsertCloudDocLiveSocket barrier rejects stale ACK on concurrent revoke, AND initial deny recovers to ACK on fast re-grant', async () => {
    // Part A: Pause inside upsertCloudDocLiveSocket (`INSERT INTO cloud_doc_live_sockets`) while ACL revokes + notifies
    const mem = createCe3TestDb();
    const hub = new GlobalTaskHub();
    const { clientWs, frames, closeAll } = await openConnectedWs(hub, mem.db);
    cleanups.push(async () => {
      await closeAll();
      await hub.stop();
    });

    let upsertStarted!: () => void;
    const upsertStartedPromise = new Promise<void>((r) => { upsertStarted = r; });
    let releaseUpsert!: () => void;
    const upsertBarrier = new Promise<void>((r) => { releaseUpsert = r; });

    let pauseNextUpsertDocA = true;
    mem.setUpsertHook(async (docId, inTx) => {
      if (pauseNextUpsertDocA && docId === 'doc_a') {
        expect(inTx).toBe(true);
        pauseNextUpsertDocA = false;
        upsertStarted();
        await upsertBarrier;
      }
    });

    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    await upsertStartedPromise;

    // Right AFTER INSERT executed inside the uncommitted TX (before release), a second DB reader MUST NOT see any committed mode='edit' for doc_a!
    expect([...mem.liveSockets.values()].some((r) => r.doc_id === 'doc_a')).toBe(false);
    expect(mem.sawCommittedModeEdit('doc_a')).toBe(false);

    // While final DB upsert is in-flight inside TX, revoke doc_a + call notifyCloudDocAccessChanged
    mem.shares.get('cs_a')!.revoked_at = Date.now();
    const notifyPromise = hub.notifyCloudDocAccessChanged(mem.db, ['doc_a']);
    releaseUpsert();
    await notifyPromise;

    await vi.waitFor(() => {
      expect(frames.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_a'
        && f.allowed === false
        && f.reason === 'share_revoked',
      )).toBe(true);
    });
    expect(mem.getTxRollbacks()).toBeGreaterThanOrEqual(1);
    expect(mem.sawCommittedModeEdit('doc_a')).toBe(false);
    expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_a')).toBe(false);
    expect([...mem.liveSockets.values()].some((r) => r.doc_id === 'doc_a')).toBe(false);

    // Confirm sibling doc_b still commits cleanly and receives DOC_SUBSCRIBE_ACK on same WS
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_b')).toBe(true);
    });
    mem.setUpsertHook(null);

    // Part B: Initial deny/downgrade -> fast re-grant to editor while paused in session check MUST NOT swallow DOC_SUBSCRIBE_ACK!
    mem.docs.get('doc_b')!.user_id = 'u-owner';
    mem.shares.get('cs_b')!.role = 'viewer'; // starts downgraded as viewer
    hub.configureCloudDocLiveOps({
      db: mem.db,
      storage: new LocalCloudDocStorage(os.tmpdir()),
      env: { JWT_SIGNING_KEY: JWT_KEY } as Env,
    });
    mem.editorSessions.set('doc_b:k-b:sess-b', {
      doc_id: 'doc_b',
      session_key: 'k-b',
      session_id: 'sess-b',
      engine: 'onlyoffice',
      status: 'room_active',
      room_id: 'room-b',
      policy_v: 1,
      expires_at: Date.now() + 60_000,
      last_seen_at: Date.now(),
    });
    const sessionTokenB = signCloudDocEditorSessionToken(
      { docId: 'doc_b', userId: 'u-bob', sessionKey: 'k-b', sessionId: 'sess-b', roomId: 'room-b' },
      JWT_KEY,
    );

    let bSessionStarted!: () => void;
    const bSessionStartedPromise = new Promise<void>((r) => { bSessionStarted = r; });
    let releaseBSession!: () => void;
    const bSessionBarrier = new Promise<void>((r) => { releaseBSession = r; });

    const origQueryOne = mem.db.queryOne.bind(mem.db);
    vi.spyOn(mem.db, 'queryOne').mockImplementation(async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM cloud_doc_editor_sessions WHERE doc_id = $1 AND session_key = $2 AND session_id = $3')) {
        bSessionStarted();
        await bSessionBarrier;
      }
      return origQueryOne(sql, params);
    });

    clientWs.send(JSON.stringify({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
      docId: 'doc_b',
      mode: 'edit',
      editorGeneration: 2,
      editorSessionKey: 'k-b',
      editorSessionToken: sessionTokenB,
    }));
    await bSessionStartedPromise;

    // Quickly restore doc_b share to editor BEFORE lock commit runs
    mem.shares.get('cs_b')!.role = 'editor';
    releaseBSession();

    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === 'doc_b')).toBe(true);
    });
    expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED && f.docId === 'doc_b')).toBe(false);
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_b')?.mode).toBe('edit');
  });

  it('Round 3 P0 #3: across two 30s ticks with one hung doc_blocked, silently revoked/downgraded doc_a settles <=60s while doc_b continues updating and doc_blocked never piles up', async () => {
    const mem = createCe3TestDb();
    const hub = new GlobalTaskHub();
    hub.setCloudDocAccessRevalidateTimeoutMs(45_000);
    const { clientWs, frames, closeAll } = await openConnectedWs(hub, mem.db);

    let docBlockedHungCalls = 0;
    let releaseBlocked!: () => void;
    const blockedBarrier = new Promise<void>((r) => { releaseBlocked = r; });
    let hangDocBlocked = false;

    cleanups.push(async () => {
      releaseBlocked?.();
      await closeAll();
      await hub.stop();
    });

    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_blocked', mode: 'edit', editorGeneration: 1 }));
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK).length).toBe(3);
    });

    const origQuery = mem.db.query.bind(mem.db);
    vi.spyOn(mem.db, 'query').mockImplementation(async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (hangDocBlocked && s.includes('FROM cloud_doc_shares') && Array.isArray(params) && params[1] === 'doc_blocked') {
        docBlockedHungCalls += 1;
        await blockedBarrier;
      }
      return origQuery(sql, params);
    });

    vi.useFakeTimers();
    await hub.start(undefined, mem.db);
    hangDocBlocked = true;

    // Tick 1 at t = 30s: doc_blocked hangs; doc_a and doc_b finish Tick 1
    await vi.advanceTimersByTimeAsync(CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS + 50);
    expect(docBlockedHungCalls).toBe(1);
    expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED && f.docId === 'doc_a')).toBe(false);

    // Between Tick 1 and Tick 2: silently downgrade doc_a in DB while doc_blocked is STILL stuck!
    mem.shares.get('cs_a')!.role = 'viewer';

    // Tick 2 at t = 60s (still <= 60_000ms!): skips stuck doc_blocked (no duplicate queuing), revalidates doc_a and doc_b!
    await vi.advanceTimersByTimeAsync(CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS + 50);
    vi.useRealTimers();

    expect(docBlockedHungCalls).toBe(1);
    await vi.waitFor(() => {
      expect(frames.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_a'
        && f.allowed === true
        && f.role === 'viewer'
        && f.reason === 'role_downgraded',
      )).toBe(true);
    });
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_a')?.mode).toBe('view');
    expect([...mem.liveSockets.values()].find((r) => r.doc_id === 'doc_b')?.mode).toBe('edit');

    // Sibling doc_b continues receiving live updates unaffected
    await hub.notifyCloudDocUpdated(mem.db, {
      docId: 'doc_b',
      docVersion: 7,
      saveSeq: 0,
      contentSha256: 'sha-b-v7',
    });
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED && f.docId === 'doc_b' && f.docVersion === 7)).toBe(true);
    });
    expect(clientWs.readyState).toBe(WebSocket.OPEN);
    releaseBlocked();
  });

  it('Round 4 P0 #2: slow post-ACL DB cleanup crossing >10s worker timeout NEVER swallows confirmed CLOUD_DOC_ACCESS_CHANGED while sibling doc_b updates continue', async () => {
    const mem = createCe3TestDb();
    const hub = new GlobalTaskHub();
    const { clientWs, frames, closeAll } = await openConnectedWs(hub, mem.db);

    let cleanupReached = false;
    let releaseCleanup!: () => void;
    const cleanupBarrier = new Promise<void>((r) => { releaseCleanup = r; });

    cleanups.push(async () => {
      releaseCleanup?.();
      await closeAll();
      await hub.stop();
    });

    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_a', mode: 'edit', editorGeneration: 1 }));
    clientWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: 'doc_b', mode: 'edit', editorGeneration: 1 }));
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK).length).toBe(2);
    });

    // Silently downgrade doc_a in DB without notify, AND hang DB cleanup (`upsertCloudDocLiveSocket` for view) across >10s deadline!
    mem.shares.get('cs_a')!.role = 'viewer';
    mem.setUpsertHook(async (docId) => {
      if (docId === 'doc_a') {
        cleanupReached = true;
        await cleanupBarrier;
      }
    });

    vi.useFakeTimers();
    await hub.start(undefined, mem.db);

    // Tick 1 at 30s confirms doc_a is downgraded, then blocks in slow post-ACL DB cleanup;
    // advance +15s past the 10_000ms CLOUD_DOC_ACCESS_REVALIDATE_TIMEOUT_MS worker timeout BEFORE releasing SQL cleanup!
    await vi.advanceTimersByTimeAsync(CLOUD_DOC_ACCESS_REVALIDATE_INTERVAL_MS + 50);
    expect(cleanupReached).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();

    // Even BEFORE slow cleanup finishes, client MUST have received CLOUD_DOC_ACCESS_CHANGED!
    await vi.waitFor(() => {
      expect(frames.some((f) =>
        f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
        && f.docId === 'doc_a'
        && f.allowed === true
        && f.role === 'viewer'
        && f.reason === 'role_downgraded',
      )).toBe(true);
    });

    // Sibling doc_b stays untouched and receives live updates seamlessly while doc_a cleanup releases cleanly
    await hub.notifyCloudDocUpdated(mem.db, {
      docId: 'doc_b',
      docVersion: 8,
      saveSeq: 0,
      contentSha256: 'sha-b-v8',
    });
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED && f.docId === 'doc_b' && f.docVersion === 8)).toBe(true);
    });
    expect(clientWs.readyState).toBe(WebSocket.OPEN);
    releaseCleanup();
  });
});
