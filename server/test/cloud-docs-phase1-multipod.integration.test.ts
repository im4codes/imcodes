/**
 * Real PostgreSQL + multi-pod integration tests for Phase 1 Cloud Docs concurrency fence,
 * Stage-A/B drain gate, opaque DB-backed doc-ws tickets, cross-pod PG LISTEN/NOTIFY,
 * automatic PG disconnect reconnect + doc.resync, and live ACL 4003 enforcement.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { buildApp, createServerWebSocketServer } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser } from '../src/db/queries.js';
import {
  insertCloudDoc,
  setCloudDocWopiDbLocksReady,
  upsertCloudDocShare,
} from '../src/db/cloud-docs.js';
import { buildCloudDocStorageKey, LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import type { Env } from '../src/env.js';
import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import {
  buildBlankDocumentBytes,
  consumeOnlyOfficeDocWsTicket,
  resetOnlyOfficeDocumentKeyCacheForTests,
  verifyLiveDocWsTicketAccess,
} from '../src/routes/onlyoffice.js';
import { CLOUD_DOC_ERROR_CODES, ONLYOFFICE_DOC_WS_PATH } from '../../shared/cloud-docs.js';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
} from '../../shared/global-task-mode.js';
import { verifyJwt } from '../src/security/crypto.js';
import { handleWopiGetFile } from '../src/routes/wopi.js';
import { buildWopiCloudDocFileId, issueWopiAccessCredential } from '../src/services/collabora-wopi.js';

const JWT_KEY = 'multipod-pg-integration-signing-key-32c!';
const OO_SECRET = 'multipod-pg-onlyoffice-jwt-secret-32c!';

function resolvePortableOfficeCliBin(): string | null {
  const fromEnv = process.env.OFFICECLI_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (fs.existsSync('/usr/local/bin/officecli')) return '/usr/local/bin/officecli';
  return null;
}

const PORTABLE_OFFICECLI_BIN = resolvePortableOfficeCliBin();

function bearer(userId: string) {
  return { Authorization: `Bearer ${signJwt({ sub: userId, role: 'member' }, JWT_KEY, 3600)}` };
}

async function attachPodHttpAndWs(
  db: Database,
  env: Env,
  storage: LocalCloudDocStorage,
  hub: GlobalTaskHub,
): Promise<{
  app: ReturnType<typeof buildApp>;
  server: http.Server;
  baseUrl: string;
  wsBase: string;
  close: () => Promise<void>;
}> {
  const app = buildApp(env, { cloudDocStorage: storage });
  const wss = createServerWebSocketServer();
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(', '));
    }
    const webReq = new Request(reqUrl.toString(), {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
    });
    const webRes = await app.fetch(webReq);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  });

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ticket = url.searchParams.get('ticket');
    if (url.pathname === GLOBAL_TASK_WS_PATH) {
      const payload = ticket ? verifyJwt(ticket, env.JWT_SIGNING_KEY) : null;
      if (!payload || typeof payload.sub !== 'string') {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        void hub.handleConnection(ws, payload.sub as string, db, 0);
      });
      return;
    }
    if (url.pathname === ONLYOFFICE_DOC_WS_PATH) {
      if (!ticket) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const claims = await consumeOnlyOfficeDocWsTicket(db, ticket);
      if (!claims) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const allowed = await verifyLiveDocWsTicketAccess(db, claims);
      if (!allowed) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        void hub.handleDocWsConnection(ws, claims, db);
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const port = (server.address() as { port: number }).port;
  return {
    app,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('Phase 1 Multi-Pod PostgreSQL Integration', () => {
  let dbA: Database;
  let dbB: Database;
  let adminDb: Database;
  let tmpDir: string;
  let storage: LocalCloudDocStorage;
  let cmdServiceHandler: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
  let origFetch: typeof globalThis.fetch;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL!;
    adminDb = createDatabase(url);
    await runMigrations(adminDb);
    dbA = createDatabase(url);
    dbB = createDatabase(url);

    await createUser(adminDb, 'mp-owner', 'mp_owner', 'Owner');
    await createUser(adminDb, 'mp-bob', 'mp_bob', 'Bob');
    await adminDb.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, created_at)
       VALUES ($1, $2, 'MP Server', $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      ['mp-srv-1', 'mp-owner', sha256Hex('mp-srv-secret'), Date.now()],
    );

    origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl.includes('/coauthoring/CommandService.ashx') && cmdServiceHandler) {
        return cmdServiceHandler(targetUrl, init);
      }
      return origFetch(input, init);
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await dbA.close();
    await dbB.close();
    await adminDb.close();
  });

  beforeEachEnv();
  function beforeEachEnv() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-phase1-pg-'));
    storage = new LocalCloudDocStorage(tmpDir);
  }

  afterEach(async () => {
    resetOnlyOfficeDocumentKeyCacheForTests();
    cmdServiceHandler = null;
    delete process.env.OFFICECLI_BIN;
    await setCloudDocWopiDbLocksReady(adminDb, false).catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-phase1-pg-'));
    storage = new LocalCloudDocStorage(tmpDir);
  });

  function makeEnv(db: Database, overrides: Partial<Env> = {}): Env {
    return {
      DB: db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'mp-bot-secret',
      ALLOWED_ORIGINS: 'https://app.im.codes,http://127.0.0.1',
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

  it('Stage-A/B drain across real PG pods + cross-pod FOR UPDATE lock + active ONLYOFFICE status=6/status=2 + WOPI lock fence + OFFICE_ENGINE=none', async () => {
    const docId = `cdoc_mp_${Date.now()}`;
    const initialBytes = await buildBlankDocumentBytes('.docx');
    const storageKey = buildCloudDocStorageKey('mp-owner', docId, 1);
    const written = await storage.write(storageKey, initialBytes);
    await insertCloudDoc(adminDb, {
      id: docId,
      userId: 'mp-owner',
      folderId: null,
      name: 'MultiPod.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: written.sizeBytes,
      contentSha256: written.sha256,
      storageKey,
    });

    await setCloudDocWopiDbLocksReady(adminDb, false);
    cmdServiceHandler = async () => new Response(JSON.stringify({ error: 1 }), { status: 200 });

    const collaboraEnvA = makeEnv(dbA, {
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_URL: 'https://app.im.codes/collabora',
      COLLABORA_INTERNAL_URL: 'http://collabora:9980',
    });
    const podA = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const collaboraPodA = buildApp(collaboraEnvA, { cloudDocStorage: storage });
    const podB = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const nonePodB = buildApp(makeEnv(dbB, { OFFICE_ENGINE: 'none', ONLYOFFICE_ENABLED: 'false' }), { cloudDocStorage: storage });

    // 1. Stage A (wopi_db_locks_ready = false): ALL persistent HTTP write routes MUST block with 503 on BOTH pods & OFFICE_ENGINE=none,
    // while legitimate human Collabora WOPI LOCK/PutFile/UNLOCK still drains cleanly!
    const fStageA = new FormData();
    fStageA.append('file', new Blob([initialBytes]), 'MultiPod.docx');
    expect((await podA.request(`/api/cloud-docs/${docId}/file`, { method: 'PUT', headers: bearer('mp-owner'), body: fStageA })).status).toBe(503);
    expect((await podB.request(`/api/cloud-docs/${docId}/content`, {
      method: 'PUT',
      headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'blocked in stage A' }),
    })).status).toBe(503);
    expect((await nonePodB.request(`/api/cloud-docs/${docId}/ops`, {
      method: 'POST',
      headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'blocked' } }] }),
    })).status).toBe(503);
    expect((await nonePodB.request(`/api/cloud-docs/${docId}/docbuilder`, {
      method: 'POST',
      headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ script: 'builder.OpenFile("{{INPUT_URL}}");\nbuilder.SaveFile("docx","MultiPod.docx");\nbuilder.CloseFile();', save: true }),
    })).status).toBe(503);

    const wopiFileId = buildWopiCloudDocFileId(docId);
    const wopiDrainCred = issueWopiAccessCredential({
      sourceKind: 'cloud_doc',
      fileId: wopiFileId,
      actorId: 'mp-owner',
      actorName: 'Owner',
      canWrite: true,
      allowDownload: true,
      cloudDocId: docId,
      userId: 'mp-owner',
      baseDocVersion: 1,
      sessionKey: wopiFileId,
      sessionId: 'wopi-drain-sess',
    }, collaboraEnvA);
    expect((await collaboraPodA.request(`/api/wopi/files/${wopiFileId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wopiDrainCred.accessToken}`, 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'drain-lock-1' },
    })).status).toBe(200);
    expect((await collaboraPodA.request(`/api/wopi/files/${wopiFileId}/contents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wopiDrainCred.accessToken}`, 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'drain-lock-1' },
      body: initialBytes,
    })).status).toBe(200);
    expect((await collaboraPodA.request(`/api/wopi/files/${wopiFileId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wopiDrainCred.accessToken}`, 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'drain-lock-1' },
    })).status).toBe(200);

    // 2. Flip Stage B (wopi_db_locks_ready = true) -> cross-pod ONLYOFFICE edit on podA blocks PUT /file & POST /ops on podB across status=6 forcesave until status=2 closes room
    await setCloudDocWopiDbLocksReady(adminDb, true);

    const cfgRes = await podA.request(`/api/cloud-docs/${docId}/onlyoffice/config?mode=edit`, { headers: bearer('mp-owner') });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as {
      editorSessionKey: string;
      config: { document: { url: string }; editorConfig: { callbackUrl: string } };
    };
    const fileRes = await podB.request(new URL(cfg.config.document.url).pathname);
    expect(fileRes.status).toBe(200);

    // Concurrent PUT /file on podB blocked with 409 editor_session_active
    const fWhileOpen = new FormData();
    fWhileOpen.append('file', new Blob([initialBytes]), 'MultiPod.docx');
    const blockedPutB = await podB.request(`/api/cloud-docs/${docId}/file`, {
      method: 'PUT',
      headers: bearer('mp-owner'),
      body: fWhileOpen,
    });
    expect(blockedPutB.status).toBe(409);
    expect((await blockedPutB.json()).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);

    // Real human forcesave callback status=6 on podA -> increments save_seq=1 in PG AND keeps session active!
    const bytesUrl = 'https://app.im.codes/onlyoffice/cache/files/cb-fake-save.docx';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl.includes('/cache/files/cb-fake-save.docx')) {
        return new Response(await buildBlankDocumentBytes('.docx'), { status: 200 });
      }
      if (targetUrl.includes('/coauthoring/CommandService.ashx') && cmdServiceHandler) {
        return cmdServiceHandler(targetUrl, init);
      }
      return origFetch(input, init);
    });
    const cb6 = signJwt({ status: 6, key: cfg.editorSessionKey, url: bytesUrl }, OO_SECRET, 300);
    const cb6Res = await podA.request(new URL(cfg.config.editorConfig.callbackUrl).pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cb6 }),
    });
    expect(cb6Res.status).toBe(200);
    expect((await (await podB.request(`/api/cloud-docs/${docId}/doc-state`, { headers: bearer('mp-owner') })).json()).saveSeq).toBe(1);

    // After status=6 forcesave, session MUST still block podB PUT /file (409)!
    const fAfterSave6 = new FormData();
    fAfterSave6.append('file', new Blob([initialBytes]), 'MultiPod.docx');
    expect((await podB.request(`/api/cloud-docs/${docId}/file`, { method: 'PUT', headers: bearer('mp-owner'), body: fAfterSave6 })).status).toBe(409);

    // Human final save callback status=2 on podA -> bumps docVersion 1 -> 2 and clears room session in PG
    const cb2 = signJwt({ status: 2, key: cfg.editorSessionKey, url: bytesUrl }, OO_SECRET, 300);
    const cb2Res = await podA.request(new URL(cfg.config.editorConfig.callbackUrl).pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: cb2 }),
    });
    expect(cb2Res.status).toBe(200);

    // Stale file/:token (v1) requested on podB after commit (v2) returns 409 stale_document_key!
    const staleRes = await podB.request(new URL(cfg.config.document.url).pathname);
    expect(staleRes.status).toBe(409);
    expect((await staleRes.json()).error).toBe(CLOUD_DOC_ERROR_CODES.STALE_DOCUMENT_KEY);

    // Real PostgreSQL FOR UPDATE row lock contention between dbA TX and podB HTTP PUT /file
    let releaseDbATx!: () => void;
    const dbALocked = new Promise<void>((resLock) => {
      void dbA.transaction(async (tx) => {
        await tx.queryOne('SELECT id FROM cloud_docs WHERE id = $1 FOR UPDATE', [docId]);
        resLock();
        await new Promise<void>((resUnlock) => { releaseDbATx = resUnlock; });
      });
    });
    await dbALocked;
    const fContention = new FormData();
    fContention.append('file', new Blob([initialBytes]), 'MultiPod.docx');
    let podBFinishedBeforeUnlock = false;
    const podBPutPromise = podB.request(`/api/cloud-docs/${docId}/file`, {
      method: 'PUT',
      headers: bearer('mp-owner'),
      body: fContention,
    }).then((r) => {
      podBFinishedBeforeUnlock = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(podBFinishedBeforeUnlock).toBe(false);
    releaseDbATx();
    const podBPutRes = await podBPutPromise;
    expect(podBPutRes.status).toBe(200);

    // Real DB-backed Collabora WOPI LOCK -> PutFile -> UNLOCK on collaboraPodA blocks podB PUT /file with 409 until UNLOCK on collaboraPodA
    const wopiCred = issueWopiAccessCredential({
      sourceKind: 'cloud_doc',
      fileId: wopiFileId,
      actorId: 'mp-owner',
      actorName: 'Owner',
      canWrite: true,
      allowDownload: true,
      cloudDocId: docId,
      userId: 'mp-owner',
      baseDocVersion: 4,
      sessionKey: wopiFileId,
      sessionId: 'wopi-sess-1',
    }, collaboraEnvA);
    const wopiLockRes = await collaboraPodA.request(`/api/wopi/files/${wopiFileId}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wopiCred.accessToken}`,
        'X-WOPI-Override': 'LOCK',
        'X-WOPI-Lock': 'cool-lock-1',
      },
    });
    expect(wopiLockRes.status).toBe(200);
    const wopiPutFileRes = await collaboraPodA.request(`/api/wopi/files/${wopiFileId}/contents`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wopiCred.accessToken}`,
        'X-WOPI-Override': 'PUT',
        'X-WOPI-Lock': 'cool-lock-1',
      },
      body: initialBytes,
    });
    expect(wopiPutFileRes.status).toBe(200);
    const fUnderWopi = new FormData();
    fUnderWopi.append('file', new Blob([initialBytes]), 'MultiPod.docx');
    expect((await podB.request(`/api/cloud-docs/${docId}/file`, { method: 'PUT', headers: bearer('mp-owner'), body: fUnderWopi })).status).toBe(409);
    const wopiUnlockRes = await collaboraPodA.request(`/api/wopi/files/${wopiFileId}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wopiCred.accessToken}`,
        'X-WOPI-Override': 'UNLOCK',
        'X-WOPI-Lock': 'cool-lock-1',
      },
    });
    expect(wopiUnlockRes.status).toBe(200);

    // After UNLOCK on collaboraPodA, podB PUT /file succeeds!
    const fAfterWopiUnlock = new FormData();
    fAfterWopiUnlock.append('file', new Blob([initialBytes]), 'MultiPod.docx');
    expect((await podB.request(`/api/cloud-docs/${docId}/file`, { method: 'PUT', headers: bearer('mp-owner'), body: fAfterWopiUnlock })).status).toBe(200);
    void handleWopiGetFile;
  }, 30_000);

  it.skipIf(!PORTABLE_OFFICECLI_BIN)('cross-pod POST /ops with real OFFICECLI_BIN succeeds after WOPI unlock and bumps version in shared PG', async () => {
    process.env.OFFICECLI_BIN = PORTABLE_OFFICECLI_BIN!;
    const docId = `cdoc_mp_ops_${Date.now()}`;
    const bytes = await buildBlankDocumentBytes('.docx');
    const key = buildCloudDocStorageKey('mp-owner', docId, 1);
    const written = await storage.write(key, bytes);
    await insertCloudDoc(adminDb, {
      id: docId,
      userId: 'mp-owner',
      folderId: null,
      name: 'OpsMP.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: written.sizeBytes,
      contentSha256: written.sha256,
      storageKey: key,
    });
    await setCloudDocWopiDbLocksReady(adminDb, true);
    cmdServiceHandler = async () => new Response(JSON.stringify({ error: 1 }), { status: 200 });

    const podA = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const podB = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const opsRes = await podB.request(`/api/cloud-docs/${docId}/ops`, {
      method: 'POST',
      headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: 1,
        ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'MultiPod Committed' } }],
      }),
    });
    expect(opsRes.status).toBe(200);
    expect((await (await podA.request(`/api/cloud-docs/${docId}/doc-state`, { headers: bearer('mp-owner') })).json()).docVersion).toBe(2);
  }, 30_000);

  it('cross-pod opaque doc-ws-ticket one-time consumption, cross-pod PG LISTEN/NOTIFY, real PG disconnect reconnect doc.resync, and revoked-before-reconnect 4003', async () => {
    const url = process.env.TEST_DATABASE_URL!;
    const docId = `cdoc_ws_mp_${Date.now()}`;
    cmdServiceHandler = async () => new Response(JSON.stringify({ error: 1 }), { status: 200 });
    const bytes = await buildBlankDocumentBytes('.docx');
    const storageKey = buildCloudDocStorageKey('mp-owner', docId, 1);
    const written = await storage.write(storageKey, bytes);
    await insertCloudDoc(adminDb, {
      id: docId,
      userId: 'mp-owner',
      folderId: null,
      name: 'Sync.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: written.sizeBytes,
      contentSha256: written.sha256,
      storageKey,
    });
    const share = await upsertCloudDocShare(adminDb, {
      targetKind: 'doc',
      targetId: docId,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'viewer',
      allowDownload: true,
      createdBy: 'mp-owner',
    });

    await adminDb.execute(
      `INSERT INTO document_shares (id, server_id, target_kind, target_path, share_mode, target_user_id, role, allow_download, share_token_hash, created_by, created_at, updated_at)
       VALUES ($1, 'mp-srv-1', 'file', '/docs/mp.docx', 'external_link', '*', 'viewer', true, $3, 'mp-owner', $2, $2)
       ON CONFLICT (id) DO NOTHING`,
      ['mp-ds-bob', Date.now(), sha256Hex('raw-share-secret-should-not-leak')],
    );

    const hubA = new GlobalTaskHub();
    const hubB = new GlobalTaskHub();
    await hubA.start(url, dbA);
    await hubB.start(url, dbB);
    const podA = await attachPodHttpAndWs(dbA, makeEnv(dbA), storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, makeEnv(dbB), storage, hubB);

    try {
      // 1. Cross-pod opaque doc-ws-ticket issued on Pod A, consumed on Pod B, replayed on Pod A -> 401
      const ticketRes = await fetch(`${podA.baseUrl}/api/onlyoffice/doc-ws-ticket`, {
        method: 'POST',
        headers: { ...bearer('mp-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'mp-srv-1',
          path: '/docs/mp.docx',
          shareToken: 'raw-share-secret-should-not-leak',
          deviceToken: 'raw-device-secret-should-not-leak',
        }),
      });
      expect(ticketRes.status).toBe(200);
      const { ticket: opaqueTicket } = (await ticketRes.json()) as { ticket: string };
      expect(opaqueTicket).not.toContain('.');
      const docWsUrlB = `${podB.wsBase}${ONLYOFFICE_DOC_WS_PATH}?ticket=${encodeURIComponent(opaqueTicket)}`;
      expect(docWsUrlB).not.toContain('raw-share-secret-should-not-leak');
      expect(docWsUrlB).not.toContain('raw-device-secret-should-not-leak');

      const docWsB = new WebSocket(docWsUrlB, { origin: 'https://app.im.codes' });
      docWsB.on('error', () => {});
      const openedFrame = await new Promise<Record<string, unknown>>((resOpen, rejOpen) => {
        docWsB.once('message', (d) => resOpen(JSON.parse(String(d)) as Record<string, unknown>));
        docWsB.once('unexpected-response', (_r, res) => rejOpen(new Error(`docWsB HTTP ${res.statusCode}`)));
      });
      expect(openedFrame.type).toBe(GLOBAL_TASK_MODE_MSG.DOC_WS_OPEN);
      docWsB.close();

      // Same opaque ticket replayed on Pod A MUST fail 401 against shared Postgres!
      const replayCode = await new Promise<number>((resReplay) => {
        const dup = new WebSocket(`${podA.wsBase}${ONLYOFFICE_DOC_WS_PATH}?ticket=${encodeURIComponent(opaqueTicket)}`, {
          origin: 'https://app.im.codes',
        });
        dup.on('unexpected-response', (_r, res) => resReplay(res.statusCode ?? 0));
        dup.on('error', () => resReplay(401));
      });
      expect(replayCode).toBe(401);

      // 2. Subscribe Bob on Pod B's GlobalTaskHub; notify on Pod A travels over real PG LISTEN/NOTIFY to Pod B
      const gtRes = await fetch(`${podB.baseUrl}${GLOBAL_TASK_TICKET_PATH}`, {
        method: 'POST',
        headers: bearer('mp-bob'),
      });
      const { ticket: gtTicket } = (await gtRes.json()) as { ticket: string };
      const bobFrames: Array<Record<string, unknown>> = [];
      const bobWs = new WebSocket(`${podB.wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicket)}`, {
        origin: 'https://app.im.codes',
      });
      bobWs.on('error', () => {});
      const bobClosePromise = new Promise<number>((r) => {
        bobWs.on('close', (code) => r(code));
      });
      await new Promise<void>((r) => bobWs.once('open', () => r()));
      bobWs.on('message', (d) => {
        try { bobFrames.push(JSON.parse(String(d)) as Record<string, unknown>); } catch { /* ignore */ }
      });
      bobWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId, editorGeneration: 1 }));
      await vi.waitFor(() => expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK)).toBe(true));

      await hubA.notifyCloudDocUpdated(dbA, {
        docId,
        docVersion: 1,
        saveSeq: 1,
        contentSha256: 'sha-pg-notify',
      });
      await vi.waitFor(() => {
        expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED && f.saveSeq === 1)).toBe(true);
      });

      // 3. Terminate hubB's REAL Postgres LISTEN backend, commit docVersion=2 on Pod A while hubB is offline,
      //    then wait for PG reconnect + automatic DOC_RESYNC and verify Pod B catches up on doc-state!
      await setCloudDocWopiDbLocksReady(adminDb, true);
      expect(bytes.readUInt32LE(bytes.length - 22)).toBe(0x06054b50);
      expect(bytes.readUInt16LE(bytes.length - 2)).toBe(0);
      const updatedDocBytes = Buffer.concat([
        bytes.subarray(0, bytes.length - 2),
        Buffer.from([8, 0]),
        Buffer.from('resyncv2', 'utf8'),
      ]);
      const updatedSha256 = sha256Hex(updatedDocBytes);

      const resyncCountBefore = bobFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length;
      const listenerPidRows = await adminDb.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND query LIKE 'LISTEN %'`,
      );
      expect(listenerPidRows.length).toBeGreaterThanOrEqual(1);
      for (const row of listenerPidRows) {
        await adminDb.queryOne('SELECT pg_terminate_backend($1)', [row.pid]).catch(() => {});
      }
      await vi.waitFor(() => {
        expect(hubB.isPgListening()).toBe(false);
      }, { timeout: 5_000 });

      const form = new FormData();
      form.append('file', new Blob([updatedDocBytes]), 'Sync.docx');
      form.append('expectedVersion', '1');
      const commitRes = await podA.app.request(`/api/cloud-docs/${docId}/file`, {
        method: 'PUT',
        headers: bearer('mp-owner'),
        body: form,
      });
      expect(commitRes.status).toBe(200);

      // Wait for real PG reconnect cycle (~1s initial backoff) to emit DOC_RESYNC automatically!
      await vi.waitFor(() => {
        expect(hubB.isPgListening()).toBe(true);
        expect(bobFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length).toBeGreaterThan(resyncCountBefore);
      }, { timeout: 10_000 });

      // While disconnected, Bob NEVER received CLOUD_DOC_UPDATED for docVersion=2; client catches up via Pod B doc-state on DOC_RESYNC.
      expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED && f.docVersion === 2)).toBe(false);
      const caughtUpRes = await podB.app.request(`/api/cloud-docs/${docId}/doc-state`, {
        headers: bearer('mp-bob'),
      });
      expect(caughtUpRes.status).toBe(200);
      const caughtUpState = (await caughtUpRes.json()) as { docVersion: number; contentSha256: string };
      expect(caughtUpState.docVersion).toBe(2);
      expect(caughtUpState.contentSha256).toBe(updatedSha256);

      // 4. Revoke Bob's share BEFORE a second real PG LISTEN disconnect -> reconnect MUST close Bob's socket 4003 with zero extra DOC_RESYNC!
      const resyncBeforeRevoke = bobFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length;
      await adminDb.execute(`UPDATE cloud_doc_shares SET revoked_at = $1 WHERE id = $2`, [Date.now(), share.id]);

      const pidRows2 = await adminDb.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND query LIKE 'LISTEN %'`,
      );
      expect(pidRows2.length).toBeGreaterThanOrEqual(1);
      for (const row of pidRows2) {
        await adminDb.queryOne('SELECT pg_terminate_backend($1)', [row.pid]).catch(() => {});
      }

      expect(await bobClosePromise).toBe(4003);
      expect(bobFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length).toBe(resyncBeforeRevoke);
    } finally {
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  }, 30_000);
});
