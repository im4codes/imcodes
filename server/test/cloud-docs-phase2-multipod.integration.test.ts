/**
 * Real PostgreSQL + multi-pod WebSocket/HTTP integration tests for Phase 2 Cloud Docs L2
 * zero-reload live cell synchronization, cross-pod durable state & recovery, ONLYOFFICE
 * forcesave/callback userdata correlation, and preflight-gated Collabora Calc L2.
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
  claimCloudDocLiveOpDispatchCas,
  findCloudDocLiveOpByIdempotencyKey,
  findCloudDocLiveOpByOpId,
  getCloudDocById,
  getCloudDocEditorSessionById,
  getWopiLockRow,
  insertCloudDoc,
  insertPendingCloudDocLiveOp,
  listActiveCloudDocEditorSessions,
  listActiveCloudDocLiveSockets,
  listActiveWopiLocksForDoc,
  listClosedEditorSessionsWithStorageKeys,
  setCloudDocWopiDbLocksReady,
  upsertCloudDocEditorSession,
  upsertCloudDocShare,
  verifyAndActivateCloudDocEditorSession,
} from '../src/db/cloud-docs.js';
import { buildCloudDocStorageKey, LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { sha256Hex, signJwt, verifyJwt } from '../src/security/crypto.js';
import type { Env } from '../src/env.js';
import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import { buildBlankDocumentBytes, buildZipArchive } from '../src/services/ooxml-zip.js';
import { readXlsxCellValueFromBytes } from '../src/services/cloud-doc-content.js';
import {
  beginFallbackInProgressTx1,
  commitFallbackPhase1WithSharedTx2,
  encodePendingTargetResultJson,
  reconcileStaleCloudDocLiveOps,
  recoverStaleFallbackInProgress,
  resetCollaboraCalcL2PreflightCacheForTests,
  resolveAmbiguousFallbackTx2,
  setCloudDocLiveOpsTestFaultHooksForTests,
  signCloudDocEditorSessionToken,
} from '../src/services/cloud-doc-live-ops.js';
import { CLOUD_DOC_ERROR_CODES } from '../../shared/cloud-docs.js';
import { GLOBAL_TASK_MODE_MSG, GLOBAL_TASK_TICKET_PATH, GLOBAL_TASK_WS_PATH } from '../../shared/global-task-mode.js';
import { computeCloudDocDocumentKey, signCloudDocOnlyOfficeToken } from '../src/routes/cloud-docs.js';
import { buildWopiCloudDocFileId, issueWopiAccessCredential } from '../src/services/collabora-wopi.js';
import { resolveOnlyOfficeJwtSecret } from '../src/services/onlyoffice-command.js';

const JWT_KEY = 'multipod-pg-p2-signing-key-32c!!';
const OO_SECRET = 'multipod-pg-p2-onlyoffice-secret-32!';

function bearer(userId: string) {
  return { Authorization: `Bearer ${signJwt({ sub: userId, role: 'member' }, JWT_KEY, 3600)}` };
}

async function buildModifiedXlsxBytes(sheetName: string, cellRef: string, val: string | number): Promise<Buffer> {
  const isNum = typeof val === 'number';
  const cellXml = isNum
    ? `<c r="${cellRef.toUpperCase()}"><v>${val}</v></c>`
    : `<c r="${cellRef.toUpperCase()}" t="inlineStr"><is><t>${String(val)}</t></is></c>`;
  const rowNum = cellRef.replace(/^[A-Za-z]+/, '');
  return buildZipArchive([
    {
      name: '[Content_Types].xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets>` +
        '</workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="${rowNum}">${cellXml}</row></sheetData></worksheet>`,
    },
  ]);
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
  const app = buildApp(env, { cloudDocStorage: storage, globalTaskHub: hub });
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
    const abortCtrl = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortCtrl.abort();
    });
    const webReq = new Request(reqUrl.toString(), {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
      signal: abortCtrl.signal,
    });
    const webRes = await app.fetch(webReq, env);
    res.statusCode = webRes.status;
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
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
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      try { wss.close(); } catch { /* ignore */ }
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function openGlobalWs(
  baseUrl: string,
  wsBase: string,
  userId: string,
): Promise<{ ws: WebSocket; frames: Array<Record<string, unknown>>; waitForFrame: (pred: (f: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>> }> {
  const ticketRes = await fetch(`${baseUrl}${GLOBAL_TASK_TICKET_PATH}`, {
    method: 'POST',
    headers: bearer(userId),
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const ws = new WebSocket(`${wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket)}`);
  const frames: Array<Record<string, unknown>> = [];
  const waiters = new Set<{ pred: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void }>();

  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    frames.push(parsed);
    for (const w of [...waiters]) {
      if (w.pred(parsed)) {
        waiters.delete(w);
        w.resolve(parsed);
      }
    }
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen());
    ws.once('error', (err) => rejectOpen(err));
  });

  return {
    ws,
    frames,
    waitForFrame: (pred, timeoutMs = 4000) => {
      const existing = frames.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveFrame, rejectFrame) => {
        const entry = { pred, resolve: resolveFrame };
        const timer = setTimeout(() => {
          waiters.delete(entry);
          rejectFrame(new Error(`Timed out waiting for WS frame`));
        }, timeoutMs);
        waiters.add({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolveFrame(f);
          },
        });
      });
    },
  };
}

describe('Phase 2 Multi-Pod L2 PostgreSQL Integration', () => {
  let dbA: Database;
  let dbB: Database;
  let adminDb: Database;
  let dbUrl: string;
  let tmpDir: string;
  let storage: LocalCloudDocStorage;
  let cmdServiceHandler: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
  let ooDownloadHandler: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
  let collaboraCapsHandler: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
  let origFetch: typeof globalThis.fetch;

  beforeAll(async () => {
    dbUrl = process.env.TEST_DATABASE_URL!;
    adminDb = createDatabase(dbUrl);
    await runMigrations(adminDb);
    dbA = createDatabase(dbUrl);
    dbB = createDatabase(dbUrl);

    await createUser(adminDb, 'mp2-owner', 'mp2_owner', 'Owner');
    await createUser(adminDb, 'mp2-bob', 'mp2_bob', 'Bob');
    await setCloudDocWopiDbLocksReady(adminDb, true);

    origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl.includes('/coauthoring/CommandService.ashx') && cmdServiceHandler) {
        return cmdServiceHandler(targetUrl, init);
      }
      if (
        (targetUrl.includes('onlyoffice/cache/files/download') || targetUrl.includes('onlyoffice:80/cache/files/download'))
        && ooDownloadHandler
      ) {
        return ooDownloadHandler(targetUrl, init);
      }
      if (targetUrl.includes('/hosting/capabilities') && collaboraCapsHandler) {
        return collaboraCapsHandler(targetUrl, init);
      }
      if (targetUrl.includes('/hosting/discovery') && collaboraCapsHandler) {
        return new Response(
          '<wopi-discovery><net-zone name="external-https"><app name="calc"><action name="edit" ext="xlsx" urlsrc="https://cool.im.codes/browser/cool.html?"/></app></net-zone></wopi-discovery>',
          { status: 200, headers: { 'Content-Type': 'application/xml' } },
        );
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

  function setupPods(envOverrides: Partial<Env> = {}) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-phase2-pg-'));
    storage = new LocalCloudDocStorage(tmpDir);
    const makeEnv = (db: Database): Env =>
      ({
        DB: db,
        DATABASE_URL: dbUrl,
        JWT_SIGNING_KEY: JWT_KEY,
        BOT_ENCRYPTION_KEY: 'multipod-bot-encryption-key-32c!!',
        ONLYOFFICE_JWT_SECRET: OO_SECRET,
        OFFICE_ENGINE: 'onlyoffice',
        ONLYOFFICE_ENABLED: 'true',
        ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice:80',
        ONLYOFFICE_PUBLIC_URL: 'https://oo.im.codes',
        SERVER_URL: 'https://app.im.codes',
        CLOUD_DOC_AI_WRITES_ENABLED: 'true',
        NODE_ENV: 'test',
        ...envOverrides,
      }) as Env;

    const hubA = new GlobalTaskHub();
    const hubB = new GlobalTaskHub();
    return { envA: makeEnv(dbA), envB: makeEnv(dbB), hubA, hubB };
  }

  afterEach(() => {
    cmdServiceHandler = null;
    ooDownloadHandler = null;
    collaboraCapsHandler = null;
    resetCollaboraCalcL2PreflightCacheForTests();
    setCloudDocLiveOpsTestFaultHooksForTests(null);
    try {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  });

  it('ONLYOFFICE cross-pod L2 happy path, forcesave userdata correlation, pre-apply reject, stale generation ignore & zero doc_version bump', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);

    try {
      const docId = `cdoc_p2_oo_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const key = buildCloudDocStorageKey('mp2-owner', docId, 1);
      await storage.write(key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: docId,
        userId: 'mp2-owner',
        name: 'Budget.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: key,
        contentSha256: sha256Hex(blankBytes),
      });

      const docKey = computeCloudDocDocumentKey(docId, 1);
      const docToken = signCloudDocOnlyOfficeToken(
        {
          cloudDocId: docId,
          userId: 'mp2-owner',
          actorName: 'Owner',
          docVersion: 1,
          documentKey: docKey,
          sessionId: 'sess-oo-1',
        },
        JWT_KEY,
        3600,
      );
      const { roomId: ooRoom1 } = await upsertCloudDocEditorSession(adminDb, {
        docId,
        sessionKey: docKey,
        sessionId: 'sess-oo-1',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const ooToken1 = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-owner', sessionKey: docKey, sessionId: 'sess-oo-1', roomId: ooRoom1 },
        JWT_KEY,
      );

      // Browser opens WS against Pod B with editorGeneration=2
      const client = await openGlobalWs(podB.baseUrl, podB.wsBase, 'mp2-owner');
      client.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 2,
        editorSessionKey: docKey,
        editorSessionToken: ooToken1,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await client.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      // Prepare saved bytes when CommandService forcesave is triggered by Pod B
      let savedBytes = blankBytes;
      let forcesaveCount = 0;
      cmdServiceHandler = async (_url, init) => {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { c?: string; key?: string; userdata?: string };
        if (reqBody.c === 'forcesave' && reqBody.userdata) {
          forcesaveCount += 1;
          savedBytes = await buildModifiedXlsxBytes('Sheet1', 'B2', 'Approved Live');
          ooDownloadHandler = async () => new Response(savedBytes, { status: 200 });
          const cbSecret = resolveOnlyOfficeJwtSecret(envA);
          const cbPayload = {
            status: 6,
            key: docKey,
            url: 'http://onlyoffice:80/cache/files/download?id=1',
            userdata: reqBody.userdata,
          };
          const cbJwt = signJwt(cbPayload, cbSecret, 300);
          void fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${docToken}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...cbPayload, token: cbJwt }),
          });
          return new Response(JSON.stringify({ error: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 1 }), { status: 200 });
      };

      // Browser handler responds to CLOUD_DOC_LIVE_OP on Pod B (also tests ignoring stale generation first!)
      let lastLiveOp: Record<string, unknown> | null = null;
      client.ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
          lastLiveOp = msg;
          // Emit a bogus stale editorGeneration ACK first -> must be ignored cleanly
          client.ws.send(JSON.stringify({
            type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
            docId,
            opId: msg.opId,
            editorGeneration: 99,
            applied: false,
            reason: 'stale',
          }));
          if (msg.sheetName === 'MissingSheet') {
            client.ws.send(JSON.stringify({
              type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
              docId,
              opId: msg.opId,
              editorGeneration: msg.editorGeneration,
              applied: false,
              reason: 'missing_sheet',
            }));
          } else {
            client.ws.send(JSON.stringify({
              type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
              docId,
              opId: msg.opId,
              editorGeneration: msg.editorGeneration,
              applied: true,
            }));
          }
        }
      });

      // POST /ops on Pod A -> cross-pod PG NOTIFY -> Pod B pushes live op -> forcesave -> callback -> 200 phase2_live!
      const opsRes = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-happy-oo-01',
          ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'Approved Live' } }],
        }),
      });
      expect(opsRes.status).toBe(200);
      const opsJson = await opsRes.json() as { ok: boolean; syncMode: string; engine: string; doc: { docVersion: number }; opId: string };
      expect(opsJson.ok).toBe(true);
      expect(opsJson.syncMode).toBe('phase2_live');
      expect(opsJson.engine).toBe('onlyoffice');
      expect(opsJson.doc.docVersion).toBe(1); // doc_version unchanged -> L1 suppresses reload!
      expect(forcesaveCount).toBe(1);
      expect(lastLiveOp?.sheetName).toBe('Sheet1');
      const updatedDocRow = await getCloudDocById(adminDb, docId);
      expect(updatedDocRow).toBeTruthy();
      expect((await readXlsxCellValueFromBytes(await storage.read(updatedDocRow!.storage_key), 'Sheet1', 'B2')).value).toBe('Approved Live');

      // Idempotent replay with same key & body returns cached 200 without re-triggering forcesave!
      const replayRes = await fetch(`${podB.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-happy-oo-01',
          ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'Approved Live' } }],
        }),
      });
      expect(replayRes.status).toBe(200);
      expect(forcesaveCount).toBe(1);

      // Same idempotencyKey with different payload -> 409 idempotency_conflict
      const conflictKeyRes = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-happy-oo-01',
          ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'Different Value' } }],
        }),
      });
      expect(conflictKeyRes.status).toBe(409);
      const conflictJson = await conflictKeyRes.json() as { error: string };
      expect(conflictJson.error).toBe(CLOUD_DOC_ERROR_CODES.IDEMPOTENCY_CONFLICT);

      // Missing sheet -> pre-apply 422 rejected_before_apply without forcesave!
      const rejectRes = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-reject-sheet-01',
          ops: [{ command: 'set', path: '/MissingSheet/A1', props: { value: 123 } }],
        }),
      });
      expect(rejectRes.status).toBe(422);
      expect(forcesaveCount).toBe(1);
      client.ws.close();
    } finally {
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });

  it('202 outcome_unknown, 409 live_op_in_flight, 403 ACL revocation & status=4 room-close reconciliation + Collabora preflight gate', async () => {
    const { envA, envB, hubA, hubB } = setupPods({ COLLABORA_CALC_L2_VERIFIED: 'false' });
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);

    try {
      const docId = `cdoc_p2_rec_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const key = buildCloudDocStorageKey('mp2-owner', docId, 1);
      await storage.write(key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: docId,
        userId: 'mp2-owner',
        name: 'Unknown.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: key,
        contentSha256: sha256Hex(blankBytes),
      });
      await upsertCloudDocShare(adminDb, {
        targetKind: 'doc',
        targetId: docId,
        shareMode: 'user',
        targetUserId: 'mp2-bob',
        role: 'editor',
        allowDownload: true,
        createdBy: 'mp2-owner',
      });

      const docKey = computeCloudDocDocumentKey(docId, 1);
      const docToken = signCloudDocOnlyOfficeToken(
        {
          cloudDocId: docId,
          userId: 'mp2-owner',
          actorName: 'Owner',
          docVersion: 1,
          documentKey: docKey,
          sessionId: 'sess-oo-2',
        },
        JWT_KEY,
        3600,
      );
      const { roomId: ooRoom2 } = await upsertCloudDocEditorSession(adminDb, {
        docId,
        sessionKey: docKey,
        sessionId: 'sess-oo-2',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const bobToken2 = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-bob', sessionKey: docKey, sessionId: 'sess-oo-2', roomId: ooRoom2 },
        JWT_KEY,
      );

      const bobClient = await openGlobalWs(podB.baseUrl, podB.wsBase, 'mp2-bob');
      bobClient.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: docKey,
        editorSessionToken: bobToken2,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await bobClient.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      // Browser receives op and stalls (no ACK within 2500ms HTTP window) -> 202 outcome_unknown!
      const res202 = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-unknown-01',
          ops: [{ command: 'set', path: '/Sheet1/C3', props: { value: 'Reconcile Me' } }],
        }),
      });
      expect(res202.status).toBe(202);
      const body202 = await res202.json() as { status: string; opId: string; reconcilable: boolean };
      expect(body202.status).toBe('outcome_unknown');
      expect(body202.reconcilable).toBe(true);

      // Concurrent op on same docId while active op exists -> 409 live_op_in_flight
      const resConcurrent = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/D4', props: { value: 99 } }],
        }),
      });
      expect(resConcurrent.status).toBe(409);
      expect(((await resConcurrent.json()) as { error: string }).error).toBe(CLOUD_DOC_ERROR_CODES.LIVE_OP_IN_FLIGHT);

      // Revoke Bob's editor share while op is outcome_unknown -> stale ACK triggers per-doc CLOUD_DOC_ACCESS_CHANGED without closing shared WS!
      await adminDb.execute(`UPDATE cloud_doc_shares SET revoked_at = $2 WHERE target_id = $1 AND target_user_id = 'mp2-bob'`, [docId, Date.now()]);
      bobClient.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
        docId,
        opId: body202.opId,
        editorGeneration: 1,
        applied: true,
      }));
      await vi.waitFor(() => {
        expect(bobClient.frames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === docId
          && f.allowed === false
          && f.reason === 'share_revoked',
        )).toBe(true);
      }, { timeout: 5_000 });
      expect(bobClient.ws.readyState).toBe(WebSocket.OPEN);

      // Update storage bytes with C3 = 'Reconcile Me' BEFORE room closes with status=4 -> status=4 reconciles to reconciled_applied!
      await storage.write(key, await buildModifiedXlsxBytes('Sheet1', 'C3', 'Reconcile Me'));
      const cbSecret = resolveOnlyOfficeJwtSecret(envA);
      const cbPayload4 = { status: 4, key: docKey };
      const cbRes4 = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${docToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cbPayload4, token: signJwt(cbPayload4, cbSecret, 300) }),
      });
      expect(cbRes4.status).toBe(200);

      const statusRes = await fetch(`${podB.baseUrl}/api/cloud-docs/${docId}/ops/${body202.opId}`, {
        headers: bearer('mp2-owner'),
      });
      expect(statusRes.status).toBe(200);
      const statusJson = await statusRes.json() as { status: string; ok: boolean };
      expect(statusJson.status).toBe('reconciled_applied');
      expect(statusJson.ok).toBe(true);

      // Active fallback_in_progress lease -> commitFallbackPhase1WithSharedTx2 succeeds cleanly
      const stagedKey = buildCloudDocStorageKey('mp2-owner', docId, 99);
      const tx1 = await beginFallbackInProgressTx1({
        db: adminDb,
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-crash-tx2-01',
        requestDigest: 'digest-1',
        opId: 'op_crash_rec_1',
        stagedStorageKey: stagedKey,
        leaseExpiresAt: Date.now() + 30_000,
        opsApplied: 1,
        role: 'owner',
      });
      expect(tx1.ok).toBe(true);
      if (tx1.ok) {
        const newBytes = await buildModifiedXlsxBytes('Sheet1', 'E5', 'Phase1FallbackCrash');
        await storage.write(stagedKey, newBytes);
        await commitFallbackPhase1WithSharedTx2({
          db: adminDb,
          doc: tx1.current,
          opId: 'op_crash_rec_1',
          leaseToken: tx1.leaseToken,
          leaseEpoch: tx1.nextLeaseEpoch,
          expectedVersion: tx1.currentVersion,
          currentSaveSeq: tx1.currentSaveSeq,
          newStorageKey: stagedKey,
          sizeBytes: newBytes.length,
          contentSha256: sha256Hex(newBytes),
          role: 'owner',
          opsApplied: 1,
        });
        const opAfter = await findCloudDocLiveOpByOpId(adminDb, docId, 'op_crash_rec_1');
        expect(opAfter?.status).toBe('fallback_phase1');
      }

      // Simulate crash BEFORE TX 2 commit -> recoverStaleFallbackInProgress expires & unlinks unused staged key AFTER commit!
      const unusedStagedKey = buildCloudDocStorageKey('mp2-owner', docId, 100);
      await storage.write(unusedStagedKey, Buffer.from('unused-staged'));
      const tx1Crash = await beginFallbackInProgressTx1({
        db: adminDb,
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-crash-abort-02',
        requestDigest: 'digest-2',
        opId: 'op_crash_abort_2',
        stagedStorageKey: unusedStagedKey,
        leaseExpiresAt: Date.now() - 5000,
        opsApplied: 1,
        role: 'owner',
      });
      expect(tx1Crash.ok).toBe(true);
      const recovered = await recoverStaleFallbackInProgress(adminDb, storage, 'op_crash_abort_2');
      expect(recovered.status).toBe('expired_unexecuted');
      expect(await storage.exists(unusedStagedKey)).toBe(false);
    } finally {
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });

  it('Collabora Calc L2 preflight gate blocks upstream Collabora without capabilities and handles BOTH PutFile->ACK & ACK->PutFile two-part proof', async () => {
    const { envA, hubA } = setupPods({
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
      COLLABORA_INTERNAL_URL: 'http://collabora:9980',
      COLLABORA_PUBLIC_URL: 'https://cool.im.codes',
      COLLABORA_CALC_L2_VERIFIED: 'true',
      COLLABORA_CALC_L2_VERIFIED_VERSION: '26.04.6.2',
    });
    await hubA.start(dbUrl, dbA);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);

    try {
      const docId = `cdoc_p2_cool_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const key = buildCloudDocStorageKey('mp2-owner', docId, 1);
      await storage.write(key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: docId,
        userId: 'mp2-owner',
        name: 'CalcL2.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: key,
        contentSha256: sha256Hex(blankBytes),
      });

      const fileId = buildWopiCloudDocFileId(docId);
      const { accessToken: wopiToken } = issueWopiAccessCredential(
        {
          sourceKind: 'cloud_doc',
          fileId,
          cloudDocId: docId,
          baseDocVersion: 1,
          sessionKey: fileId,
          sessionId: 'sess-cool-1',
          userId: 'mp2-owner',
          actorId: 'mp2-owner',
          actorName: 'Owner',
          canWrite: true,
          allowDownload: true,
        },
        envA,
        3600,
      );

      // Lock & activate WOPI session
      const lockRes = await fetch(`${podA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiToken)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'cool-lock-1' },
      });
      expect(lockRes.status).toBe(200);
      const coolSess = await getCloudDocEditorSessionById(adminDb, docId, fileId, 'sess-cool-1');
      expect(coolSess?.room_id).toBeTruthy();
      const coolToken1 = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-owner', sessionKey: fileId, sessionId: 'sess-cool-1', roomId: coolSess!.room_id! },
        JWT_KEY,
      );

      const client = await openGlobalWs(podA.baseUrl, podA.wsBase, 'mp2-owner');
      client.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: fileId,
        editorSessionToken: coolToken1,
        engine: 'collabora',
        mode: 'edit',
      }));
      await client.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      // 1. Upstream Collabora (missing imcodesCalcL2) fails closed even if COLLABORA_CALC_L2_VERIFIED=true
      collaboraCapsHandler = async () =>
        new Response(JSON.stringify({ productName: 'Collabora Online', productVersion: '26.04.6.2', hasWopiAccessCheck: true }), { status: 200 });
      const blockedCfg = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/onlyoffice/config`, {
        headers: bearer('mp2-owner'),
      });
      expect(((await blockedCfg.json()) as { l2Supported?: boolean }).l2Supported).toBe(false);
      const blockedOps = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/F6', props: { value: 777 } }],
        }),
      });
      expect(blockedOps.status).toBe(409);

      // 2. Attested capabilities -> Order A: PutFile arrives BEFORE client ACK (PutFile alone must NOT finalize!)
      //    First verify partial imcodesCalcL2 (without atomicCellWrite/saveRespCorrelation) also blocks L2 cleanly.
      resetCollaboraCalcL2PreflightCacheForTests();
      collaboraCapsHandler = async () =>
        new Response(JSON.stringify({
          productName: 'Collabora Online',
          productVersion: '26.04.6.2',
          hasWopiAccessCheck: true,
          imcodesCalcL2: { targetConfirm: true, extendedData: true },
        }), { status: 200 });
      const partialCfg = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/onlyoffice/config`, {
        headers: bearer('mp2-owner'),
      });
      expect(((await partialCfg.json()) as { l2Supported?: boolean }).l2Supported).toBe(false);

      resetCollaboraCalcL2PreflightCacheForTests();
      collaboraCapsHandler = async () =>
        new Response(JSON.stringify({
          productName: 'Collabora Online',
          productVersion: '26.04.6.2',
          hasWopiAccessCheck: true,
          imcodesCalcL2: { targetConfirm: true, extendedData: true, atomicCellWrite: true, saveRespCorrelation: true },
        }), { status: 200 });

      let orderMode: 'put_then_ack' | 'ack_then_put' | 'target_mismatch' = 'put_then_ack';
      let capturedOpId = '';
      client.ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
          capturedOpId = String(msg.opId);
          void (async () => {
            if (orderMode === 'target_mismatch') {
              client.ws.send(JSON.stringify({
                type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
                docId,
                opId: msg.opId,
                editorGeneration: msg.editorGeneration,
                applied: false,
                reason: 'target_verification_failed',
              }));
              return;
            }
            if (orderMode === 'put_then_ack') {
              const newBytes = await buildModifiedXlsxBytes('Sheet1', 'F6', 777);
              const putRes = await fetch(`${podA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(wopiToken)}`, {
                method: 'POST',
                headers: {
                  'X-WOPI-Override': 'PUT',
                  'X-WOPI-Lock': 'cool-lock-1',
                  'X-COOL-WOPI-ExtendedData': `imcodesOpId=${String(msg.opId)}`,
                },
                body: newBytes,
              });
              expect(putRes.status).toBe(200);
              const midRow = await findCloudDocLiveOpByOpId(adminDb, docId, capturedOpId);
              expect(midRow?.status).toBe('dispatched');
              expect(midRow?.server_save_confirmed_at).not.toBeNull();
              expect(midRow?.client_ack_at).toBeNull();
              client.ws.send(JSON.stringify({
                type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
                docId,
                opId: msg.opId,
                editorGeneration: msg.editorGeneration,
                applied: true,
              }));
            } else {
              client.ws.send(JSON.stringify({
                type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
                docId,
                opId: msg.opId,
                editorGeneration: msg.editorGeneration,
                applied: true,
              }));
              await new Promise((r) => setTimeout(r, 80));
              const midRow = await findCloudDocLiveOpByOpId(adminDb, docId, capturedOpId);
              expect(midRow?.status).toBe('dispatched');
              expect(midRow?.client_ack_at).not.toBeNull();
              expect(midRow?.server_save_confirmed_at).toBeNull();
              const newBytes = await buildModifiedXlsxBytes('Sheet1', 'G7', 888);
              const putRes = await fetch(`${podA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(wopiToken)}`, {
                method: 'POST',
                headers: {
                  'X-WOPI-Override': 'PUT',
                  'X-WOPI-Lock': 'cool-lock-1',
                  'X-COOL-WOPI-ExtendedData': `imcodesOpId=${String(msg.opId)}`,
                },
                body: newBytes,
              });
              expect(putRes.status).toBe(200);
            }
          })();
        }
      });

      const opsResA = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-cool-order-a',
          ops: [{ command: 'set', path: '/Sheet1/F6', props: { value: 777 } }],
        }),
      });
      expect(opsResA.status).toBe(200);
      const opsJsonA = await opsResA.json() as { syncMode: string; engine: string; doc: { docVersion: number } };
      expect(opsJsonA.syncMode).toBe('phase2_live');
      expect(opsJsonA.doc.docVersion).toBe(2);

      // 3. Order B: ACK arrives BEFORE PutFile
      orderMode = 'ack_then_put';
      const opsResB = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 2,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-cool-order-b',
          ops: [{ command: 'set', path: '/Sheet1/G7', props: { value: 888 } }],
        }),
      });
      expect(opsResB.status).toBe(200);
      const opsJsonB = await opsResB.json() as { syncMode: string; doc: { docVersion: number } };
      expect(opsJsonB.syncMode).toBe('phase2_live');
      expect(opsJsonB.doc.docVersion).toBe(3);

      // 4. target_verification_failed rejects pre-mutation cleanly (422)
      orderMode = 'target_mismatch';
      const opsResMismatch = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 3,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/H8', props: { value: 999 } }],
        }),
      });
      expect(opsResMismatch.status).toBe(422);

      // 5. Collabora PutFile SAVEPOINT SQL error isolation: human PutFile STILL commits 200 even when L2 SQL throws 1/0!
      const coolRoomRow = await getWopiLockRow(adminDb, fileId);
      const coolRoomId = coolRoomRow?.lock_instance_id ?? null;
      expect(coolRoomId).toBeTruthy();
      const savepointOpId = `op_wopi_sp_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-wopi-sp',
        expectedVersion: 3,
        requestDigest: 'd-wopi-sp',
        opId: savepointOpId,
        status: 'dispatched',
        editorSessionKey: fileId,
        editorRoomId: coolRoomId,
        editorGeneration: 1,
        targetPodId: 'pod-a',
        targetConnId: 'conn-a',
        dispatchDeadlineAt: Date.now() + 10_000,
        resultJson: JSON.stringify({ _target: { sheetName: 'Sheet1', cellRef: 'A1', expectedValue: 'X', role: 'owner' } }),
        now: Date.now(),
      });
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeSaveProofSql: async (tx) => {
          await tx.execute('SELECT 1/0');
        },
      });
      const wopiSaveBytes = await buildModifiedXlsxBytes('Sheet1', 'A9', 'WopiHumanSaveWins');
      const wopiSpRes = await fetch(`${podA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(wopiToken)}`, {
        method: 'POST',
        headers: {
          'X-WOPI-Override': 'PUT',
          'X-WOPI-Lock': 'cool-lock-1',
          'X-COOL-WOPI-ExtendedData': `imcodesOpId=${savepointOpId}`,
        },
        body: wopiSaveBytes,
      });
      expect(wopiSpRes.status).toBe(200);
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      const docAfterWopiSave = await getCloudDocById(adminDb, docId);
      expect(Number(docAfterWopiSave?.doc_version)).toBe(4);
      expect(docAfterWopiSave?.content_sha256).toBe(sha256Hex(wopiSaveBytes));

      // 6. P0 #4: Uncorrelated Collabora PutFile (NO X-COOL-WOPI-ExtendedData) even with matching expected cell value
      //    MUST advance doc_version without settling active op!
      const uncorrWopiOpId = `op_wopi_uncorr_${Date.now()}`;
      await adminDb.execute(`DELETE FROM cloud_doc_live_ops WHERE doc_id = $1 AND status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown')`, [docId]);
      await insertPendingCloudDocLiveOp(adminDb, {
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-wopi-uncorr',
        expectedVersion: 4,
        requestDigest: 'd-wopi-uncorr',
        opId: uncorrWopiOpId,
        status: 'outcome_unknown',
        editorSessionKey: fileId,
        editorRoomId: coolRoomId,
        editorGeneration: 1,
        targetPodId: 'pod-a',
        targetConnId: 'conn-a',
        dispatchDeadlineAt: Date.now() + 10_000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'K1', expectedValue: 'UncorrelatedBytesMatch', role: 'owner', engine: 'collabora' }),
        now: Date.now(),
      });
      const uncorrBytes = await buildModifiedXlsxBytes('Sheet1', 'K1', 'UncorrelatedBytesMatch');
      const uncorrPut = await fetch(`${podA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(wopiToken)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'cool-lock-1' },
        body: uncorrBytes,
      });
      expect(uncorrPut.status).toBe(200);
      expect(Number((await getCloudDocById(adminDb, docId))?.doc_version)).toBe(5);
      // Uncorrelated save MUST NOT finalize op!
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, uncorrWopiOpId))?.status).toBe('outcome_unknown');

      // 7. P0 #5: Standalone WOPI UNLOCK without any PutFile committed during that op/session MUST keep outcome_unknown!
      const standaloneUnlockOpId = `op_unlock_noput_${Date.now()}`;
      await adminDb.execute(`DELETE FROM cloud_doc_live_ops WHERE doc_id = $1 AND status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown')`, [docId]);
      await insertPendingCloudDocLiveOp(adminDb, {
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-unlock-noput',
        expectedVersion: 5,
        requestDigest: 'd-unlock-noput',
        opId: standaloneUnlockOpId,
        status: 'outcome_unknown',
        editorSessionKey: fileId,
        editorRoomId: coolRoomId,
        editorGeneration: 1,
        targetPodId: 'pod-a',
        targetConnId: 'conn-a',
        dispatchDeadlineAt: Date.now() + 10_000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'K1', expectedValue: 'UncorrelatedBytesMatch', role: 'owner', engine: 'collabora' }),
        now: Date.now(),
      });
      const unlockRes = await fetch(`${podA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiToken)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'cool-lock-1' },
      });
      expect(unlockRes.status).toBe(200);
      const afterStandaloneUnlock = await findCloudDocLiveOpByOpId(adminDb, docId, standaloneUnlockOpId);
      expect(afterStandaloneUnlock?.room_closed_at ?? null).toBeNull();
      expect(afterStandaloneUnlock?.status).toBe('outcome_unknown');
      // Even a subsequent stale sweep keeps standalone UNLOCK op in outcome_unknown cleanly!
      await reconcileStaleCloudDocLiveOps(adminDb, storage, docId, envA);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, standaloneUnlockOpId))?.status).toBe('outcome_unknown');

      client.ws.close();
    } finally {
      await podA.close();
      await hubA.stop();
    }
  });

  it('rejects wrong same-room connection ACK, keeps post-apply uncertain ACK & post-dispatch ACL loss locked, and enforces SAVEPOINT isolation', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    await hubA.start(dbUrl, dbA);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);

    try {
      const docId = `cdoc_p2_sec_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const key = buildCloudDocStorageKey('mp2-owner', docId, 1);
      await storage.write(key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: docId,
        userId: 'mp2-owner',
        name: 'Sec.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: key,
        contentSha256: sha256Hex(blankBytes),
      });
      await upsertCloudDocShare(adminDb, {
        targetKind: 'doc',
        targetId: docId,
        shareMode: 'user',
        targetUserId: 'mp2-bob',
        role: 'editor',
        allowDownload: true,
        createdBy: 'mp2-owner',
      });

      const docKey = computeCloudDocDocumentKey(docId, 1);
      const docToken = signCloudDocOnlyOfficeToken(
        {
          cloudDocId: docId,
          userId: 'mp2-owner',
          actorName: 'Owner',
          docVersion: 1,
          documentKey: docKey,
          sessionId: 'sess-oo-sec',
        },
        JWT_KEY,
        3600,
      );
      const { roomId: secRoom } = await upsertCloudDocEditorSession(adminDb, {
        docId,
        sessionKey: docKey,
        sessionId: 'sess-oo-sec',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const secToken = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-owner', sessionKey: docKey, sessionId: 'sess-oo-sec', roomId: secRoom },
        JWT_KEY,
      );

      const ownerClient1 = await openGlobalWs(podA.baseUrl, podA.wsBase, 'mp2-owner');
      const ownerClient2 = await openGlobalWs(podA.baseUrl, podA.wsBase, 'mp2-owner');
      ownerClient1.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: docKey,
        editorSessionToken: secToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      ownerClient2.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: docKey,
        editorSessionToken: secToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await ownerClient1.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);
      await ownerClient2.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      // Respond on non-target WS connection FIRST with applied: false reason: rejected_before_apply -> MUST be ignored!
      // Respond on target WS connection with uncertain reason 'plugin_ack_timeout' -> MUST keep outcome_unknown (202, NEVER 422)!
      const handleSpoofThenUncertain = (senderWs: WebSocket, spoofWs: WebSocket) => {
        senderWs.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
            spoofWs.send(JSON.stringify({
              type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
              docId,
              opId: msg.opId,
              editorGeneration: 1,
              applied: false,
              reason: 'rejected_before_apply',
            }));
            setTimeout(() => {
              senderWs.send(JSON.stringify({
                type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
                docId,
                opId: msg.opId,
                editorGeneration: 1,
                applied: false,
                reason: 'plugin_ack_timeout',
              }));
            }, 60);
          }
        });
      };
      handleSpoofThenUncertain(ownerClient1.ws, ownerClient2.ws);
      handleSpoofThenUncertain(ownerClient2.ws, ownerClient1.ws);

      const opsRes = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: 'LockedUntilProof' } }],
        }),
      });
      expect(opsRes.status).toBe(202);
      const opsJson = await opsRes.json() as { opId: string; status: string };
      expect(opsJson.status).toBe('outcome_unknown');

      // Human uncorrelated status=6 (NO userdata!) even on bytes containing expected A1='LockedUntilProof'
      // MUST bump save_seq without settling op!
      const uncorrOoBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'LockedUntilProof');
      ooDownloadHandler = async () => new Response(uncorrOoBytes, { status: 200 });
      const cbSecret = resolveOnlyOfficeJwtSecret(envA);
      const cbUncorrPayload6 = {
        status: 6,
        key: docKey,
        url: 'http://onlyoffice:80/cache/files/download/uncorr6.xlsx',
      };
      const cbUncorrRes6 = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${docToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cbUncorrPayload6, token: signJwt(cbUncorrPayload6, cbSecret, 300) }),
      });
      expect(cbUncorrRes6.status).toBe(200);
      expect(Number((await getCloudDocById(adminDb, docId))?.save_seq)).toBe(1);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, opsJson.opId))?.status).toBe('outcome_unknown');

      // Human status=6 forcesave with injected PostgreSQL SQL error (1/0) inside L2 reconciler -> SAVEPOINT isolates error so human save STILL commits 200!
      const savedBytes = await buildModifiedXlsxBytes('Sheet1', 'A2', 'HumanSaveWins');
      ooDownloadHandler = async () => new Response(savedBytes, { status: 200 });
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeSaveProofSql: async (tx) => {
          await tx.execute('SELECT 1/0');
        },
      });
      const cbPayload6 = {
        status: 6,
        key: docKey,
        url: 'http://onlyoffice:80/cache/files/download/save6.xlsx',
        userdata: opsJson.opId,
      };
      const cbRes6 = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${docToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cbPayload6, token: signJwt(cbPayload6, cbSecret, 300) }),
      });
      expect(cbRes6.status).toBe(200);
      expect(((await cbRes6.json()) as { error: number }).error).toBe(0);
      const docAfterSave6 = await getCloudDocById(adminDb, docId);
      expect(Number(docAfterSave6?.save_seq)).toBe(2);
      expect(docAfterSave6?.content_sha256).toBe(sha256Hex(savedBytes));
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, opsJson.opId))?.status).toBe('outcome_unknown');

      // Inject SQL error specifically inside markCloudDocLiveOpsRoomClosedInTx (onBeforeRoomCloseSql) during final status=2 save
      // -> single SAVEPOINT isolates error so human final save STILL commits doc_version = 2 and finalBytes!
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeRoomCloseSql: async (tx) => {
          await tx.execute('SELECT 1/0');
        },
      });
      const finalBytes = await buildModifiedXlsxBytes('Sheet1', 'A2', 'FinalSaveWins');
      ooDownloadHandler = async () => new Response(finalBytes, { status: 200 });
      const cbPayload2 = {
        status: 2,
        key: docKey,
        url: 'http://onlyoffice:80/cache/files/download/save2.xlsx',
      };
      const cbRes2 = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${docToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cbPayload2, token: signJwt(cbPayload2, cbSecret, 300) }),
      });
      expect(cbRes2.status).toBe(200);
      expect(((await cbRes2.json()) as { error: number }).error).toBe(0);
      const docAfterSave2 = await getCloudDocById(adminDb, docId);
      expect(Number(docAfterSave2?.doc_version)).toBe(2);
      expect(docAfterSave2?.content_sha256).toBe(sha256Hex(finalBytes));
      // P0 #1: Even though SAVEPOINT rolled back L2 op row update & optional L2 writes,
      // the main TX persisted closed status on cloud_doc_editor_sessions so Pod B sweeps & closes opId cleanly, freeing uq_cloud_doc_active_live_op!
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, opsJson.opId))?.status).toBe('outcome_unknown');
      const persistedProofs = await listClosedEditorSessionsWithStorageKeys(adminDb, docId, docKey);
      expect(persistedProofs.some((s) => s.closed_at != null && s.final_committed_version === 2)).toBe(true);
      setCloudDocLiveOpsTestFaultHooksForTests(null);

      await hubB.start(dbUrl, dbB);
      const podBOnly = await attachPodHttpAndWs(dbB, envB, storage, hubB);
      try {
        await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
        expect((await findCloudDocLiveOpByOpId(adminDb, docId, opsJson.opId))?.status).toBe('expired_unknown');
        expect(await listClosedEditorSessionsWithStorageKeys(adminDb, docId, docKey)).toEqual([]);

        // Subsequent op can now enqueue cleanly without hitting uq_cloud_doc_active_live_op!
        const liveKeyV2 = computeCloudDocDocumentKey(docId, 2);
        const ownerClientV2 = await openGlobalWs(podBOnly.baseUrl, podBOnly.wsBase, 'mp2-owner');
        const { roomId: v2Room } = await upsertCloudDocEditorSession(adminDb, {
          docId,
          sessionKey: liveKeyV2,
          sessionId: 'sess-reopen-v2',
          engine: 'onlyoffice',
          status: 'room_active',
          expiresAt: Date.now() + 3600_000,
          lastSeenAt: Date.now(),
        });
        const v2Token = signCloudDocEditorSessionToken(
          { docId, userId: 'mp2-owner', sessionKey: liveKeyV2, sessionId: 'sess-reopen-v2', roomId: v2Room },
          JWT_KEY,
        );
        ownerClientV2.ws.send(JSON.stringify({
          type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
          docId,
          editorGeneration: 1,
          editorSessionKey: liveKeyV2,
          editorSessionToken: v2Token,
          engine: 'onlyoffice',
          mode: 'edit',
        }));
        await ownerClientV2.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);
        let followupDispatched = false;
        ownerClientV2.ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
            followupDispatched = true;
          }
        });
        const followupRes = await fetch(`${podBOnly.baseUrl}/api/cloud-docs/${docId}/ops`, {
          method: 'POST',
          headers: { ...bearer('mp2-bob'), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: 2,
            mediation: 'live_or_save',
            ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'EnqueuedAfterRecovery' } }],
          }),
        });
        expect(followupRes.status).toBe(202);
        const followupJson = await followupRes.json() as { opId: string; status: string };
        expect(followupJson.status).toBe('outcome_unknown');
        expect(followupDispatched).toBe(true);
        expect((await findCloudDocLiveOpByOpId(adminDb, docId, followupJson.opId))?.op_id).toBe(followupJson.opId);
        ownerClientV2.ws.close();
      } finally {
        await podBOnly.close();
        await hubB.stop();
      }

      ownerClient1.ws.close();
      ownerClient2.ws.close();
    } finally {
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      await podA.close();
      await hubA.stop();
    }
  });

  it('pins immutable final_storage_key across later version saves, retries transient storage.read errors without false expired_unknown, and recovers Collabora PutFile+UNLOCK across SAVEPOINT rollback', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);

    try {
      const docId = `cdoc_p2_pin_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const v1Key = buildCloudDocStorageKey('mp2-owner', docId, 1);
      await storage.write(v1Key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: docId,
        userId: 'mp2-owner',
        name: 'PinnedProof.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: v1Key,
        contentSha256: sha256Hex(blankBytes),
      });

      const docKey1 = computeCloudDocDocumentKey(docId, 1);
      const tokenV1 = signCloudDocOnlyOfficeToken(
        { cloudDocId: docId, userId: 'mp2-owner', actorName: 'Owner', docVersion: 1, documentKey: docKey1, sessionId: 'sess-pin-1' },
        JWT_KEY,
        3600,
      );
      const { roomId: pinRoom } = await upsertCloudDocEditorSession(adminDb, {
        docId,
        sessionKey: docKey1,
        sessionId: 'sess-pin-1',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const pinToken = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-owner', sessionKey: docKey1, sessionId: 'sess-pin-1', roomId: pinRoom },
        JWT_KEY,
      );

      const wsA = await openGlobalWs(podA.baseUrl, podA.wsBase, 'mp2-owner');
      wsA.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: docKey1,
        editorSessionToken: pinToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await wsA.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);
      // Do not ACK -> op enters outcome_unknown cleanly
      const op1Res = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: 'KeptInV2' } }],
        }),
      });
      expect(op1Res.status).toBe(202);
      const op1Body = await op1Res.json() as { opId: string; status: string };
      expect(op1Body.status).toBe('outcome_unknown');
      wsA.ws.close();

      // Pod A commits status=2 closing v1->v2 with A1='KeptInV2', while L2 savepoint fails (Pod A stops before inline reconciliation)
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeRoomCloseSql: async (tx) => {
          await tx.execute('SELECT 1/0');
        },
      });
      const v2Bytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'KeptInV2');
      ooDownloadHandler = async () => new Response(v2Bytes, { status: 200 });
      const cbSecret = resolveOnlyOfficeJwtSecret(envA);
      const cb1 = { status: 2, key: docKey1, url: 'http://onlyoffice:80/cache/files/download/pin-v2.xlsx' };
      const cbRes1 = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokenV1}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb1, token: signJwt(cb1, cbSecret, 300) }),
      });
      expect(cbRes1.status).toBe(200);
      setCloudDocLiveOpsTestFaultHooksForTests(null);

      const docV2 = await getCloudDocById(adminDb, docId);
      const v2Key = docV2!.storage_key;
      expect(Number(docV2?.doc_version)).toBe(2);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, op1Body.opId))?.status).toBe('outcome_unknown');

      // Another Pod advances version 2 -> 3 with DIFFERENT A1 content ('OverwrittenInV3'),
      // AND inject a transient failure inside deletePreviousStorageKeyIfNotPinned's pin query!
      // P0 #2: Pin query error MUST NOT delete v2Key while v3 STILL commits cleanly!
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforePinQuery: async () => {
          throw new Error('transient_pin_db_query_error');
        },
      });
      const docKey2 = computeCloudDocDocumentKey(docId, 2);
      const tokenV2 = signCloudDocOnlyOfficeToken(
        { cloudDocId: docId, userId: 'mp2-owner', actorName: 'Owner', docVersion: 2, documentKey: docKey2, sessionId: 'sess-pin-2' },
        JWT_KEY,
        3600,
      );
      const v3Bytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'OverwrittenInV3');
      ooDownloadHandler = async () => new Response(v3Bytes, { status: 200 });
      const cb2 = { status: 2, key: docKey2, url: 'http://onlyoffice:80/cache/files/download/pin-v3.xlsx' };
      const cbRes2 = await fetch(`${podB.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokenV2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb2, token: signJwt(cb2, cbSecret, 300) }),
      });
      expect(cbRes2.status).toBe(200);
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      const docV3 = await getCloudDocById(adminDb, docId);
      const v3Key = docV3!.storage_key;
      expect(Number(docV3?.doc_version)).toBe(3);
      expect(v3Key).not.toBe(v2Key);
      expect(await storage.exists(v2Key)).toBe(true);
      expect(await storage.exists(v3Key)).toBe(true);

      // Transient storage.read error on v2Key MUST keep op in outcome_unknown & keep v2Key pinned for retry
      let failOnce = true;
      const transientFailStorage: typeof storage = {
        write: (k, b) => storage.write(k, b),
        exists: (k) => storage.exists(k),
        delete: (k) => storage.delete(k),
        openStream: (k) => storage.openStream(k),
        read: async (k) => {
          if (failOnce && k === v2Key) {
            failOnce = false;
            throw new Error('transient_storage_read_error');
          }
          return storage.read(k);
        },
      };
      await reconcileStaleCloudDocLiveOps(dbB, transientFailStorage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, op1Body.opId))?.status).toBe('outcome_unknown');
      expect(await storage.exists(v2Key)).toBe(true);

      // Subsequent healthy sweep on Pod B reads exact v2Key bytes -> reconciled_applied even at doc_version=3,
      // prunes orphaned v2Key & proof row, and keeps live v3Key intact!
      await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, op1Body.opId))?.status).toBe('reconciled_applied');
      expect(await storage.exists(v2Key)).toBe(false);
      expect(await storage.exists(v3Key)).toBe(true);

      // Also verify Collabora PutFile (with sp_l2_reconcile SQL fault) + UNLOCK (with sp_l2_close SQL fault)
      // still preserves durable PutFile->UNLOCK proof so Pod B reconciles cleanly!
      const envCollab = {
        ...envA,
        OFFICE_ENGINE: 'collabora' as const,
        ONLYOFFICE_ENABLED: 'false',
        COLLABORA_ENABLED: 'true',
      };
      const podCollab = await attachPodHttpAndWs(dbA, envCollab, storage, hubA);
      try {
        const fileId = buildWopiCloudDocFileId(docId);
        const collabSessKey = 'collab-pin-sess-1';
        const { accessToken: wopiTok } = issueWopiAccessCredential(
          {
            sourceKind: 'cloud_doc',
            fileId,
            cloudDocId: docId,
            baseDocVersion: 3,
            sessionKey: collabSessKey,
            sessionId: 'cs-pin-1',
            userId: 'mp2-owner',
            actorId: 'mp2-owner',
            actorName: 'Owner',
            canWrite: true,
            allowDownload: true,
          },
          envCollab,
          600,
        );
        const collabSess = await upsertCloudDocEditorSession(adminDb, {
          docId,
          sessionKey: collabSessKey,
          sessionId: 'cs-pin-1',
          engine: 'collabora',
          status: 'room_active',
          expiresAt: Date.now() + 3600_000,
          lastSeenAt: Date.now(),
        });
        const opCollabId = `op_collab_savepoint_${Date.now()}`;
        await insertPendingCloudDocLiveOp(adminDb, {
          docId,
          actorUserId: 'mp2-owner',
          idempotencyKey: 'idem-collab-sp',
          expectedVersion: 3,
          requestDigest: 'd-collab-sp',
          opId: opCollabId,
          status: 'outcome_unknown',
          editorSessionKey: collabSessKey,
          editorRoomId: collabSess.roomId,
          editorGeneration: 1,
          targetPodId: envA.podId,
          targetConnId: 'conn-c',
          dispatchDeadlineAt: Date.now() + 5000,
          resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'B1', expectedValue: 'CollabDurable', role: 'owner', engine: 'collabora' }),
          now: Date.now(),
        });
        await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiTok)}`, {
          method: 'POST',
          headers: {
            'X-WOPI-Override': 'LOCK',
            'X-WOPI-Lock': 'lock-sp-1',
          },
        });
        setCloudDocLiveOpsTestFaultHooksForTests({
          onBeforeSaveProofSql: async (tx) => {
            await tx.execute('SELECT 1/0');
          },
          onBeforeRoomCloseSql: async (tx) => {
            await tx.execute('SELECT 1/0');
          },
        });
        const collabBytes = await buildModifiedXlsxBytes('Sheet1', 'B1', 'CollabDurable');
        const putRes = await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(wopiTok)}`, {
          method: 'POST',
          headers: {
            'X-WOPI-Override': 'PUT',
            'X-WOPI-Lock': 'lock-sp-1',
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(collabBytes),
        });
        expect(putRes.status).toBe(200);
        const unlockRes = await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiTok)}`, {
          method: 'POST',
          headers: {
            'X-WOPI-Override': 'UNLOCK',
            'X-WOPI-Lock': 'lock-sp-1',
          },
        });
        expect(unlockRes.status).toBe(200);
        expect((await findCloudDocLiveOpByOpId(adminDb, docId, opCollabId))?.status).toBe('outcome_unknown');
        const collabProofs = await listClosedEditorSessionsWithStorageKeys(adminDb, docId, collabSessKey);
        expect(collabProofs.some((s) => s.closed_at != null && s.final_committed_version === 4 && s.put_file_at != null)).toBe(true);

        setCloudDocLiveOpsTestFaultHooksForTests(null);
        await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
        expect((await findCloudDocLiveOpByOpId(adminDb, docId, opCollabId))?.status).toBe('reconciled_applied');

        // Normal ZERO-L2 save (PutFile + UNLOCK) with optional L2 SQL faults MUST still commit cleanly!
        const { accessToken: wopiTokNormal } = issueWopiAccessCredential(
          {
            sourceKind: 'cloud_doc',
            fileId,
            cloudDocId: docId,
            baseDocVersion: 4,
            sessionKey: collabSessKey,
            sessionId: 'cs-pin-2',
            userId: 'mp2-owner',
            actorId: 'mp2-owner',
            actorName: 'Owner',
            canWrite: true,
            allowDownload: true,
          },
          envCollab,
          600,
        );
        setCloudDocLiveOpsTestFaultHooksForTests({
          onBeforeSaveProofSql: async (tx) => { await tx.execute('SELECT 1/0'); },
          onBeforeRoomCloseSql: async (tx) => { await tx.execute('SELECT 1/0'); },
        });
        const normalBytes = await buildModifiedXlsxBytes('Sheet1', 'Z9', 'NormalHumanNoL2');
        const normalLock = await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiTokNormal)}`, {
          method: 'POST',
          headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-no-l2' },
        });
        expect(normalLock.status).toBe(200);
        const normalPut = await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(wopiTokNormal)}`, {
          method: 'POST',
          headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'lock-no-l2', 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(normalBytes),
        });
        expect(normalPut.status).toBe(200);
        const normalUnlock = await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiTokNormal)}`, {
          method: 'POST',
          headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-no-l2' },
        });
        expect(normalUnlock.status).toBe(200);
        const docV5 = await getCloudDocById(adminDb, docId);
        expect(Number(docV5?.doc_version)).toBe(5);
        const prevV5Key = docV5!.storage_key;

        // P0 #2 counterexample for resolveAmbiguousFallbackTx2: when ambiguous TX2 ACTUALLY committed v6
        // and recovery calls deletePreviousStorageKeyIfNotPinned under a transient pin-query failure,
        // recovery MUST still return the saved doc response cleanly and preserve prevV5Key!
        setCloudDocLiveOpsTestFaultHooksForTests(null);
        const ambigOpId = `op_ambig_pin_${Date.now()}`;
        const stagedV6Key = buildCloudDocStorageKey('mp2-owner', docId, 6);
        const v6Bytes = await buildModifiedXlsxBytes('Sheet1', 'Z10', 'AmbiguousRecovered');
        await storage.write(stagedV6Key, v6Bytes);
        const ambigTx1 = await beginFallbackInProgressTx1({
          db: adminDb,
          docId,
          actorUserId: 'mp2-owner',
          idempotencyKey: 'idem-ambig-pin',
          requestDigest: 'd-ambig-pin',
          opId: ambigOpId,
          stagedStorageKey: stagedV6Key,
          leaseExpiresAt: Date.now() + 30_000,
          opsApplied: 1,
          role: 'owner',
        });
        expect(ambigTx1.ok).toBe(true);
        if (ambigTx1.ok) {
          await commitFallbackPhase1WithSharedTx2({
            db: adminDb,
            doc: ambigTx1.current,
            opId: ambigOpId,
            leaseToken: ambigTx1.leaseToken,
            leaseEpoch: ambigTx1.nextLeaseEpoch,
            expectedVersion: ambigTx1.currentVersion,
            currentSaveSeq: ambigTx1.currentSaveSeq,
            newStorageKey: stagedV6Key,
            sizeBytes: v6Bytes.length,
            contentSha256: sha256Hex(v6Bytes),
            role: 'owner',
            opsApplied: 1,
          });
          setCloudDocLiveOpsTestFaultHooksForTests({
            onBeforePinQuery: async () => {
              throw new Error('transient_pin_db_query_error');
            },
          });
          const recoveredResp = await resolveAmbiguousFallbackTx2({
            db: adminDb,
            storage,
            docId,
            opId: ambigOpId,
            leaseToken: ambigTx1.leaseToken,
            leaseEpoch: ambigTx1.nextLeaseEpoch,
            previousStorageKey: prevV5Key,
            stagedStorageKey: stagedV6Key,
            opsApplied: 1,
          });
          setCloudDocLiveOpsTestFaultHooksForTests(null);
          expect(recoveredResp?.ok).toBe(true);
          expect(Number(recoveredResp?.doc?.docVersion)).toBe(6);
          expect(await storage.exists(prevV5Key)).toBe(true);
          expect((await findCloudDocLiveOpByOpId(adminDb, docId, ambigOpId))?.status).toBe('fallback_phase1');
        }
      } finally {
        await podCollab.close();
      }
    } finally {
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });

  it('isolates reused ONLYOFFICE documentKey (after status=4) and reused Collabora fileId across consecutive rooms', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);
    const envCollab = {
      ...envA,
      OFFICE_ENGINE: 'collabora' as const,
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
    };
    const podCollab = await attachPodHttpAndWs(dbA, envCollab, storage, hubA);

    try {
      // Part A: ONLYOFFICE status=4 closes Room 1 without version bump -> Room 2 reopens with SAME documentKey!
      // Even if Room 1's closed row remains in cloud_doc_editor_sessions, Room 2's op MUST stay outcome_unknown until Room 2 itself closes.
      const docAId = `cdoc_p2_reopen_oo_${Date.now()}`;
      const r1OoBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'Room1OO');
      const kOo1 = buildCloudDocStorageKey('mp2-owner', docAId, 1);
      await storage.write(kOo1, r1OoBytes);
      await insertCloudDoc(adminDb, {
        id: docAId,
        userId: 'mp2-owner',
        name: 'ReopenOO.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: r1OoBytes.length,
        storageKey: kOo1,
        contentSha256: sha256Hex(r1OoBytes),
      });
      const sameDocKey = computeCloudDocDocumentKey(docAId, 1);
      const tokOo1 = signCloudDocOnlyOfficeToken(
        { cloudDocId: docAId, userId: 'mp2-owner', actorName: 'Owner', docVersion: 1, documentKey: sameDocKey, sessionId: 'oo-room-1' },
        JWT_KEY,
        3600,
      );
      const sessOo1 = await upsertCloudDocEditorSession(adminDb, {
        docId: docAId,
        sessionKey: sameDocKey,
        sessionId: 'oo-room-1',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const opOo1 = `op_oo_reopen_1_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId: docAId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-oo-reopen-1',
        expectedVersion: 1,
        requestDigest: 'd-oo-r1',
        opId: opOo1,
        status: 'outcome_unknown',
        editorSessionKey: sameDocKey,
        editorRoomId: sessOo1.roomId,
        editorGeneration: 1,
        targetPodId: envA.podId,
        targetConnId: 'conn-oo1',
        dispatchDeadlineAt: Date.now() + 5000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'B1', expectedValue: 'UnsavedRoom1', role: 'owner', engine: 'onlyoffice' }),
        now: Date.now(),
      });
      // Inject savepoint failure on status=4 close mark so Room 1 leaves a closed session row in cloud_doc_editor_sessions
      // with opOo1 still outcome_unknown when Room 2 opens on the exact same documentKey.
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeRoomCloseSql: async (tx) => { await tx.execute('SELECT 1/0'); },
      });
      const cbSecret = resolveOnlyOfficeJwtSecret(envA);
      const cb4 = { status: 4, key: sameDocKey };
      const resCb4 = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokOo1}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb4, token: signJwt(cb4, cbSecret, 300) }),
      });
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      expect(resCb4.status).toBe(200);
      expect((await listClosedEditorSessionsWithStorageKeys(adminDb, docAId, sameDocKey)).length).toBe(1);

      // Verify closed Room 1 cannot be reactivated via verifyAndActivate, /onlyoffice/file, status=1, or upsert!
      expect(await verifyAndActivateCloudDocEditorSession(adminDb, {
        docId: docAId, sessionKey: sameDocKey, sessionId: 'oo-room-1', now: Date.now(),
      })).toBe(false);
      await upsertCloudDocEditorSession(adminDb, {
        docId: docAId, sessionKey: sameDocKey, sessionId: 'oo-room-1', engine: 'onlyoffice', status: 'room_active',
        expiresAt: Date.now() + 7200_000, lastSeenAt: Date.now(),
      });
      expect((await getCloudDocEditorSessionById(adminDb, docAId, sameDocKey, 'oo-room-1'))?.status).toBe('closed');
      expect((await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/file/${tokOo1}`)).status).toBe(409);

      // Pod B settles Room 1's opOo1 against Room 1's status=4 closed proof.
      await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docAId, opOo1))?.status).toBe('expired_unknown');

      // Reopen Room 2 with EXACT SAME sameDocKey (distinct room_id!) and create opOo2 in Room 2 while Room 2 is STILL open
      const sessOo2 = await upsertCloudDocEditorSession(adminDb, {
        docId: docAId,
        sessionKey: sameDocKey,
        sessionId: 'oo-room-2',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      expect(sessOo2.roomId).not.toBe(sessOo1.roomId);
      const opOo2 = `op_oo_reopen_2_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId: docAId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-oo-reopen-2',
        expectedVersion: 1,
        requestDigest: 'd-oo-r2',
        opId: opOo2,
        status: 'outcome_unknown',
        editorSessionKey: sameDocKey,
        editorRoomId: sessOo2.roomId,
        editorGeneration: 1,
        targetPodId: envA.podId,
        targetConnId: 'conn-oo2',
        dispatchDeadlineAt: Date.now() + 5000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'A1', expectedValue: 'Room1OO', role: 'owner', engine: 'onlyoffice' }),
        now: Date.now(),
      });

      // Counterexample: replay Room 1's status=4, send late status=1, and unbound status=4 (missing sessionId)
      // while Room 2 has active opOo2!
      expect((await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokOo1}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb4, token: signJwt(cb4, cbSecret, 300) }),
      })).status).toBe(200);
      const cb1 = { status: 1, key: sameDocKey };
      expect((await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokOo1}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb1, token: signJwt(cb1, cbSecret, 300) }),
      })).status).toBe(200);
      const tokNoSess = signCloudDocOnlyOfficeToken(
        { cloudDocId: docAId, userId: 'mp2-owner', actorName: 'Owner', docVersion: 1, documentKey: sameDocKey },
        JWT_KEY,
        3600,
      );
      expect((await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokNoSess}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb4, token: signJwt(cb4, cbSecret, 300) }),
      })).status).toBe(200);
      expect((await getCloudDocEditorSessionById(adminDb, docAId, sameDocKey, 'oo-room-2'))?.status).toBe('room_active');
      expect((await getCloudDocEditorSessionById(adminDb, docAId, sameDocKey, 'oo-room-2'))?.closed_at ?? null).toBeNull();

      // Late status=2 from Room 1 (closed tokOo1) MUST NOT close Room 2's session or touch Room 2's op!
      const docALateSaveId = `cdoc_p2_oo_late_s2_${Date.now()}`;
      await storage.write(buildCloudDocStorageKey('mp2-owner', docALateSaveId, 1), r1OoBytes);
      await insertCloudDoc(adminDb, {
        id: docALateSaveId, userId: 'mp2-owner', name: 'LateS2.xlsx', ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: r1OoBytes.length, storageKey: buildCloudDocStorageKey('mp2-owner', docALateSaveId, 1),
        contentSha256: sha256Hex(r1OoBytes),
      });
      const keyLateS2 = computeCloudDocDocumentKey(docALateSaveId, 1);
      const tokLate1 = signCloudDocOnlyOfficeToken(
        { cloudDocId: docALateSaveId, userId: 'mp2-owner', actorName: 'Owner', docVersion: 1, documentKey: keyLateS2, sessionId: 'oo-late-r1' },
        JWT_KEY,
        3600,
      );
      await upsertCloudDocEditorSession(adminDb, {
        docId: docALateSaveId, sessionKey: keyLateS2, sessionId: 'oo-late-r1', engine: 'onlyoffice', status: 'room_active',
        expiresAt: Date.now() + 3600_000, lastSeenAt: Date.now(),
      });
      expect((await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokLate1}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 4, key: keyLateS2, token: signJwt({ status: 4, key: keyLateS2 }, cbSecret, 300) }),
      })).status).toBe(200);
      const sessLate2 = await upsertCloudDocEditorSession(adminDb, {
        docId: docALateSaveId, sessionKey: keyLateS2, sessionId: 'oo-late-r2', engine: 'onlyoffice', status: 'room_active',
        expiresAt: Date.now() + 3600_000, lastSeenAt: Date.now(),
      });
      const opLate2 = `op_oo_late_s2_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId: docALateSaveId, actorUserId: 'mp2-owner', idempotencyKey: 'idem-late-s2',
        expectedVersion: 1, requestDigest: 'd-late-s2', opId: opLate2, status: 'outcome_unknown',
        editorSessionKey: keyLateS2, editorRoomId: sessLate2.roomId, editorGeneration: 1,
        targetPodId: envA.podId, targetConnId: 'conn-l2', dispatchDeadlineAt: Date.now() + 5000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'A1', expectedValue: 'LateFromR1', role: 'owner', engine: 'onlyoffice' }),
        now: Date.now(),
      });
      const lateSaveBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'LateFromR1');
      ooDownloadHandler = async () => new Response(lateSaveBytes, { status: 200 });
      const cbLate2 = { status: 2, key: keyLateS2, url: 'http://onlyoffice:80/cache/files/download/late-s2.xlsx' };
      expect((await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokLate1}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cbLate2, token: signJwt(cbLate2, cbSecret, 300) }),
      })).status).toBe(200);
      expect((await getCloudDocEditorSessionById(adminDb, docALateSaveId, keyLateS2, 'oo-late-r2'))?.status).toBe('room_active');
      expect((await findCloudDocLiveOpByOpId(adminDb, docALateSaveId, opLate2))?.status).toBe('outcome_unknown');

      // Pod B sweep MUST NOT let Room 1's replayed status=4/1 or late events terminate Room 2's opOo2!
      await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docAId, opOo2))?.status).toBe('outcome_unknown');
      expect((await findCloudDocLiveOpByOpId(adminDb, docALateSaveId, opLate2))?.status).toBe('outcome_unknown');

      // Now Room 2 closes with its own status=2 -> opOo2 settles against Room 2's close cleanly!
      const tokOo2 = signCloudDocOnlyOfficeToken(
        { cloudDocId: docAId, userId: 'mp2-owner', actorName: 'Owner', docVersion: 1, documentKey: sameDocKey, sessionId: 'oo-room-2' },
        JWT_KEY,
        3600,
      );
      const r2OoBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'Room1OO');
      ooDownloadHandler = async () => new Response(r2OoBytes, { status: 200 });
      const cb2Same = { status: 2, key: sameDocKey, url: 'http://onlyoffice:80/cache/files/download/oo-r2.xlsx' };
      const resCb2Same = await fetch(`${podB.baseUrl}/api/cloud-docs/onlyoffice/callback/${tokOo2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cb2Same, token: signJwt(cb2Same, cbSecret, 300) }),
      });
      expect(resCb2Same.status).toBe(200);
      expect((await findCloudDocLiveOpByOpId(adminDb, docAId, opOo2))?.status).toBe('reconciled_applied');

      // Part B: Collabora fixed fileId across Room 1 (PutFile v2 + UNLOCK w/ savepoint fault) ->
      // Room 2 (same fileId, PutFile v3 overwriting A1 + UNLOCK) BEFORE Room 1's op1 reconciles!
      // Room 1's op1 MUST STILL reconcile from Room 1's v2 snapshot (A1='CollabRoom1Only'), NOT Room 2's v3!
      const docCId = `cdoc_p2_reopen_cool_${Date.now()}`;
      const initC = await buildBlankDocumentBytes('.xlsx');
      const kC1 = buildCloudDocStorageKey('mp2-owner', docCId, 1);
      await storage.write(kC1, initC);
      await insertCloudDoc(adminDb, {
        id: docCId,
        userId: 'mp2-owner',
        name: 'ReopenCollab.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: initC.length,
        storageKey: kC1,
        contentSha256: sha256Hex(initC),
      });
      const fileId = buildWopiCloudDocFileId(docCId);
      const { accessToken: tokC1 } = issueWopiAccessCredential(
        {
          sourceKind: 'cloud_doc',
          fileId,
          cloudDocId: docCId,
          baseDocVersion: 1,
          sessionKey: fileId,
          sessionId: 'cool-room-1',
          userId: 'mp2-owner',
          actorId: 'mp2-owner',
          actorName: 'Owner',
          canWrite: true,
          allowDownload: true,
        },
        envCollab,
        600,
      );
      const sessC1 = await upsertCloudDocEditorSession(adminDb, {
        docId: docCId,
        sessionKey: fileId,
        sessionId: 'cool-room-1',
        engine: 'collabora',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const opC1 = `op_cool_r1_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId: docCId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-cool-r1',
        expectedVersion: 1,
        requestDigest: 'd-cool-r1',
        opId: opC1,
        status: 'outcome_unknown',
        editorSessionKey: fileId,
        editorRoomId: sessC1.roomId,
        editorGeneration: 1,
        targetPodId: envA.podId,
        targetConnId: 'conn-c1',
        dispatchDeadlineAt: Date.now() + 5000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'A1', expectedValue: 'CollabRoom1Only', role: 'owner', engine: 'collabora' }),
        now: Date.now(),
      });
      await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC1)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-cr1' },
      });
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeSaveProofSql: async (tx) => { await tx.execute('SELECT 1/0'); },
        onBeforeRoomCloseSql: async (tx) => { await tx.execute('SELECT 1/0'); },
      });
      const r1CollabBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'CollabRoom1Only');
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(tokC1)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'lock-cr1', 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(r1CollabBytes),
      })).status).toBe(200);
      const r1V2Key = (await getCloudDocById(adminDb, docCId))!.storage_key;
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC1)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-cr1' },
      })).status).toBe(200);
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      expect((await findCloudDocLiveOpByOpId(adminDb, docCId, opC1))?.status).toBe('outcome_unknown');

      // Room 2 reopens SAME fileId, saves v3 overwriting A1 with 'CollabRoom2Overwrite', & UNLOCKs BEFORE opC1 reconciles!
      const { accessToken: tokC2 } = issueWopiAccessCredential(
        {
          sourceKind: 'cloud_doc',
          fileId,
          cloudDocId: docCId,
          baseDocVersion: 2,
          sessionKey: fileId,
          sessionId: 'cool-room-2',
          userId: 'mp2-owner',
          actorId: 'mp2-owner',
          actorName: 'Owner',
          canWrite: true,
          allowDownload: true,
        },
        envCollab,
        600,
      );
      await upsertCloudDocEditorSession(adminDb, {
        docId: docCId,
        sessionKey: fileId,
        sessionId: 'cool-room-2',
        engine: 'collabora',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC2)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-cr2' },
      });
      const r2CollabBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'CollabRoom2Overwrite');
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(tokC2)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'lock-cr2', 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(r2CollabBytes),
      })).status).toBe(200);
      expect(await storage.exists(r1V2Key)).toBe(true);
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC2)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-cr2' },
      })).status).toBe(200);

      // Pod B sweeps opC1 -> MUST reconcile against Room 1's v2 snapshot (A1='CollabRoom1Only') -> reconciled_applied!
      await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docCId, opC1))?.status).toBe('reconciled_applied');

      // Room 3 opens SAME fileId with opC3 and UNLOCKs WITHOUT PutFile ->
      // THEN Room 4 opens SAME fileId and saves PutFile v4 + UNLOCK matching opC3's expected cell value!
      // Neither Room 3 nor Room 4 may cross-settle opC3!
      const { accessToken: tokC3 } = issueWopiAccessCredential(
        {
          sourceKind: 'cloud_doc',
          fileId,
          cloudDocId: docCId,
          baseDocVersion: 3,
          sessionKey: fileId,
          sessionId: 'cool-room-3',
          userId: 'mp2-owner',
          actorId: 'mp2-owner',
          actorName: 'Owner',
          canWrite: true,
          allowDownload: true,
        },
        envCollab,
        600,
      );
      const sessC3 = await upsertCloudDocEditorSession(adminDb, {
        docId: docCId,
        sessionKey: fileId,
        sessionId: 'cool-room-3',
        engine: 'collabora',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const opC3 = `op_cool_r3_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId: docCId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-cool-r3',
        expectedVersion: 3,
        requestDigest: 'd-cool-r3',
        opId: opC3,
        status: 'outcome_unknown',
        editorSessionKey: fileId,
        editorRoomId: sessC3.roomId,
        editorGeneration: 1,
        targetPodId: envA.podId,
        targetConnId: 'conn-c3',
        dispatchDeadlineAt: Date.now() + 5000,
        resultJson: encodePendingTargetResultJson({ sheetName: 'Sheet1', cellRef: 'A1', expectedValue: 'CollabRoom4ShouldNotSettleC3', role: 'owner', engine: 'collabora' }),
        now: Date.now(),
      });
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC3)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-cr3' },
      })).status).toBe(200);
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC3)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-cr3' },
      })).status).toBe(200);
      await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docCId, opC3))?.status).toBe('outcome_unknown');

      // Room 4 opens SAME fileId, saves v4 with 'CollabRoom4ShouldNotSettleC3' and UNLOCKs ->
      // Pod B sweep MUST NOT let Room 4's PutFile+UNLOCK settle Room 3's opC3!
      const { accessToken: tokC4 } = issueWopiAccessCredential(
        {
          sourceKind: 'cloud_doc',
          fileId,
          cloudDocId: docCId,
          baseDocVersion: 3,
          sessionKey: fileId,
          sessionId: 'cool-room-4',
          userId: 'mp2-owner',
          actorId: 'mp2-owner',
          actorName: 'Owner',
          canWrite: true,
          allowDownload: true,
        },
        envCollab,
        600,
      );
      const sessC4 = await upsertCloudDocEditorSession(adminDb, {
        docId: docCId,
        sessionKey: fileId,
        sessionId: 'cool-room-4',
        engine: 'collabora',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      expect(sessC4.roomId).not.toBe(sessC3.roomId);
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC4)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-cr4' },
      })).status).toBe(200);
      const r4CollabBytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'CollabRoom4ShouldNotSettleC3');
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}/contents?access_token=${encodeURIComponent(tokC4)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'PUT', 'X-WOPI-Lock': 'lock-cr4', 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(r4CollabBytes),
      })).status).toBe(200);
      expect((await fetch(`${podCollab.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(tokC4)}`, {
        method: 'POST',
        headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-cr4' },
      })).status).toBe(200);
      await reconcileStaleCloudDocLiveOps(dbB, storage, null, envB);
      expect((await findCloudDocLiveOpByOpId(adminDb, docCId, opC3))?.status).toBe('outcome_unknown');
      // Also verify closed tokC3 cannot be reactivated or generate a new L2 proof on replay!
      expect(await verifyAndActivateCloudDocEditorSession(adminDb, {
        docId: docCId, sessionKey: fileId, sessionId: 'cool-room-3', now: Date.now(),
      })).toBe(false);
    } finally {
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      await podCollab.close();
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });

  it('prevents sweep starvation past 100 outcome_unknown rows, protects still-open/unclosed rooms, proves pg_locks TX2 contention, cross-pod recovery & late notify, and atomic TX1 ACL+version fencing', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    let dispatchHookSeen = false;
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);

    try {
      const docId = `cdoc_p2_race_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const key = buildCloudDocStorageKey('mp2-owner', docId, 1);
      await storage.write(key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: docId,
        userId: 'mp2-owner',
        name: 'Race.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: key,
        contentSha256: sha256Hex(blankBytes),
      });

      // 1. Insert 105 unrelated open outcome_unknown rows across 105 docs + 1 expired pending_dispatch op
      const noisePrefix = `cdoc_p2_noise_${Date.now()}`;
      const noiseDocId = `${noisePrefix}_0`;
      const oldNow = Date.now() - 86_400_000;
      const targetJson = JSON.stringify({ _target: { sheetName: 'Sheet1', cellRef: 'A1', expectedValue: 1, role: 'owner' } });
      await adminDb.execute(
        `INSERT INTO cloud_docs (id, user_id, name, ext, mime_type, size_bytes, storage_key, content_sha256, doc_version, save_seq, created_at, updated_at)
         SELECT $1 || '_' || g, 'mp2-owner', 'Noise' || g || '.xlsx', '.xlsx',
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                100, 'mp2-owner/' || $1 || '_' || g || '/v1', $2, 1, 0, $3, $3
         FROM generate_series(0, 104) AS g`,
        [noisePrefix, sha256Hex(blankBytes), oldNow],
      );
      await adminDb.execute(
        `INSERT INTO cloud_doc_live_ops (
           op_id, doc_id, actor_user_id, idempotency_key, expected_version, request_digest,
           status, editor_session_key, editor_generation, target_pod_id, target_conn_id,
           dispatch_deadline_at, result_json, created_at, updated_at
         )
         SELECT 'op_' || $1 || '_' || g, $1 || '_' || g, 'mp2-owner', 'noise-idem-' || g, 1, 'd',
                'outcome_unknown', 'still-open-session', 1, 'pod-x', 'conn-x',
                $2, $3, $2, $2
         FROM generate_series(0, 104) AS g`,
        [noisePrefix, oldNow, targetJson],
      );
      // Still-open session row whose TTL has expired, WITHOUT room_closed_at and CommandService reports room still active!
      await upsertCloudDocEditorSession(adminDb, {
        docId: noiseDocId,
        sessionKey: 'still-open-session',
        sessionId: 'sess-noise',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: oldNow,
        lastSeenAt: oldNow,
      });
      cmdServiceHandler = async () => new Response(JSON.stringify({ error: 0, users: ['mp2-owner'] }), { status: 200 });

      const expiredPendingId = `op_exp_pending_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'exp-pending-idem',
        expectedVersion: 1,
        requestDigest: 'd2',
        opId: expiredPendingId,
        status: 'pending_dispatch',
        editorSessionKey: 'sk-1',
        editorGeneration: 1,
        targetPodId: 'pod-a',
        targetConnId: 'conn-a',
        dispatchDeadlineAt: Date.now() - 1000,
        resultJson: '{}',
        now: oldNow,
      });

      await reconcileStaleCloudDocLiveOps(adminDb, storage, undefined, envA);
      // Expired pending_dispatch was NOT starved by 105 outcome_unknown rows!
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, expiredPendingId))?.status).toBe('expired_unexecuted');
      // Noise op in still-open room past TTL stayed outcome_unknown!
      const sampleNoise = await adminDb.queryOne<{ status: string }>(
        `SELECT status FROM cloud_doc_live_ops WHERE doc_id = $1 AND status = 'outcome_unknown' LIMIT 1`,
        [noiseDocId],
      );
      expect(sampleNoise?.status).toBe('outcome_unknown');
      // Even after session row disappears AND OFFICE_ENGINE switches to 'collabora', without verified room_closed_at it stays outcome_unknown!
      await adminDb.execute(`DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1`, [noiseDocId]);
      await reconcileStaleCloudDocLiveOps(adminDb, storage, noiseDocId, { ...envA, OFFICE_ENGINE: 'collabora', ONLYOFFICE_ENABLED: 'false', COLLABORA_ENABLED: 'true' });
      expect((await findCloudDocLiveOpByOpId(adminDb, noiseDocId, `op_${noisePrefix}_0`))?.status).toBe('outcome_unknown');

      await adminDb.execute(`DELETE FROM cloud_doc_live_ops WHERE doc_id LIKE $1`, [`${noisePrefix}_%`]);
      await adminDb.execute(`DELETE FROM cloud_docs WHERE id LIKE $1`, [`${noisePrefix}_%`]);

      // 2. Concurrent TX 2 vs recoverStaleFallbackInProgress on Pod B with real pg_locks contention!
      const stagedKey = buildCloudDocStorageKey('mp2-owner', docId, 50);
      const tx1Barrier = await beginFallbackInProgressTx1({
        db: adminDb,
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-barrier-01',
        requestDigest: 'digest-barrier',
        opId: 'op_barrier_1',
        stagedStorageKey: stagedKey,
        leaseExpiresAt: Date.now() + 10_000,
        opsApplied: 1,
        role: 'owner',
      });
      expect(tx1Barrier.ok).toBe(true);
      if (tx1Barrier.ok) {
        const stagedBytes = await buildModifiedXlsxBytes('Sheet1', 'B2', 'BarrierWins');
        await storage.write(stagedKey, stagedBytes);
        let releaseBarrier!: () => void;
        let hitBarrier!: () => void;
        const barrierReached = new Promise<void>((r) => { hitBarrier = r; });
        const barrierWait = new Promise<void>((r) => { releaseBarrier = r; });
        setCloudDocLiveOpsTestFaultHooksForTests({
          onBeforeFallbackTx2Commit: async () => {
            hitBarrier();
            await barrierWait;
          },
        });
        const tx2Promise = commitFallbackPhase1WithSharedTx2({
          db: dbA,
          doc: tx1Barrier.current,
          opId: 'op_barrier_1',
          leaseToken: tx1Barrier.leaseToken,
          leaseEpoch: tx1Barrier.nextLeaseEpoch,
          expectedVersion: tx1Barrier.currentVersion,
          currentSaveSeq: tx1Barrier.currentSaveSeq,
          newStorageKey: stagedKey,
          sizeBytes: stagedBytes.length,
          contentSha256: sha256Hex(stagedBytes),
          role: 'owner',
          opsApplied: 1,
        });
        await barrierReached;
        const recoverPromise = recoverStaleFallbackInProgress(dbB, storage, 'op_barrier_1', Date.now() + 60_000);
        // Observe REAL PostgreSQL lock wait on pg_locks BEFORE releasing TX 2 barrier!
        let lockWaitObserved = false;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const row = await adminDb.queryOne<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM pg_locks WHERE granted = false`);
          if ((row?.cnt ?? 0) > 0) {
            lockWaitObserved = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(lockWaitObserved).toBe(true);
        releaseBarrier();
        const [tx2Out, recOut] = await Promise.all([tx2Promise, recoverPromise]);
        expect(tx2Out.op.status).toBe('fallback_phase1');
        expect(recOut.status).toBe('noop');
        expect(recOut.op?.status).toBe('fallback_phase1');
        expect(await storage.exists(stagedKey)).toBe(true);
      }
      setCloudDocLiveOpsTestFaultHooksForTests(null);

      // 3. Real Pod A crash right after dispatch CAS (before ws.send & before caller marks outcome_unknown):
      //    DB MUST remain 'dispatched' with 0 ws.send frames; ONLY Pod B transitions dispatched -> outcome_unknown after ACK deadline -> real status=2 close!
      let resolveDispatchHook!: () => void;
      const dispatchHookReached = new Promise<void>((r) => { resolveDispatchHook = r; });
      hubA.configureCloudDocLiveOps({
        db: dbA,
        storage,
        env: envA,
        onBeforeDispatchSend: async () => {
          dispatchHookSeen = true;
          resolveDispatchHook();
          return false; // Pod A stops after claimCloudDocLiveOpDispatchCas before ws.send!
        },
      });
      const client = await openGlobalWs(podA.baseUrl, podA.wsBase, 'mp2-owner');
      const liveKey = computeCloudDocDocumentKey(docId, 2);
      const docToken2 = signCloudDocOnlyOfficeToken(
        {
          cloudDocId: docId,
          userId: 'mp2-owner',
          actorName: 'Owner',
          docVersion: 2,
          documentKey: liveKey,
          sessionId: 'sess-pod-stop',
        },
        JWT_KEY,
        3600,
      );
      const { roomId: stopRoom } = await upsertCloudDocEditorSession(adminDb, {
        docId,
        sessionKey: liveKey,
        sessionId: 'sess-pod-stop',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const stopToken = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-owner', sessionKey: liveKey, sessionId: 'sess-pod-stop', roomId: stopRoom },
        JWT_KEY,
      );
      client.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: liveKey,
        editorSessionToken: stopToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await client.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      // First verify actual POST /ops routing of §G fallback values (=1+1, +A1, 00123) on active subscribed room ->
      // enters Phase 1 (409 cloud_doc_editor_session_active) with ZERO WS dispatch & ZERO cloud_doc_live_ops rows!
      for (const [idx, fallbackVal] of ['=1+1', '+A1', '00123'].entries()) {
        const fbKey = `idem-p1-route-${idx}`;
        const fbRes = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
          method: 'POST',
          headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: 2,
            mediation: 'live_or_save',
            idempotencyKey: fbKey,
            ops: [{ command: 'set', path: '/Sheet1/C1', props: { value: fallbackVal } }],
          }),
        });
        expect(fbRes.status).toBe(409);
        expect(((await fbRes.json()) as { error: string }).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);
        expect(await findCloudDocLiveOpByIdempotencyKey(adminDb, docId, 'mp2-owner', fbKey)).toBeNull();
      }
      expect(client.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);

      const podStopCtrl = new AbortController();
      const crashedIdemKey = `idem-pod-crash-${Date.now()}`;
      const podStopPromise = fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 2,
          mediation: 'live_or_save',
          idempotencyKey: crashedIdemKey,
          ops: [{ command: 'set', path: '/Sheet1/C1', props: { value: 'PodStopped' } }],
        }),
        signal: podStopCtrl.signal,
      }).catch(() => null);

      await dispatchHookReached;
      expect(dispatchHookSeen).toBe(true);
      const crashedOpRow = await findCloudDocLiveOpByIdempotencyKey(adminDb, docId, 'mp2-owner', crashedIdemKey);
      expect(crashedOpRow?.status).toBe('dispatched');
      expect(client.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);

      // Abort Pod A request BEFORE caller waitUntil fallback runs -> DB row remains genuinely 'dispatched'!
      podStopCtrl.abort();
      await podStopPromise;
      await new Promise((r) => setTimeout(r, 40));
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, crashedOpRow!.op_id))?.status).toBe('dispatched');
      client.ws.close();

      // ONLY Pod B sweeps past dispatched_ack_deadline_at -> transitions dispatched -> outcome_unknown!
      await reconcileStaleCloudDocLiveOps(dbB, storage, docId, envB, Date.now() + 30_000);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, crashedOpRow!.op_id))?.status).toBe('outcome_unknown');

      // Real status=2 final save closes room & reconciles Pod A's crashed op cleanly without manual row deletion!
      const closeAfterCrashBytes = await buildModifiedXlsxBytes('Sheet1', 'C1', 'NotExecutedYet');
      ooDownloadHandler = async () => new Response(closeAfterCrashBytes, { status: 200 });
      const cbSecret2 = resolveOnlyOfficeJwtSecret(envB);
      const cbClose2 = { status: 2, key: liveKey, url: 'http://onlyoffice:80/cache/files/download/close-crash.xlsx' };
      const cbCloseRes = await fetch(`${podB.baseUrl}/api/cloud-docs/onlyoffice/callback/${docToken2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cbClose2, token: signJwt(cbClose2, cbSecret2, 300) }),
      });
      expect(cbCloseRes.status).toBe(200);
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, crashedOpRow!.op_id))?.status).toBe('expired_unknown');

      // Also verify late PG notify past dispatch_deadline_at is rejected by Pod B CAS (expired_unexecuted, zero ws.send)
      const clientB = await openGlobalWs(podB.baseUrl, podB.wsBase, 'mp2-owner');
      const liveKey3 = computeCloudDocDocumentKey(docId, 3);
      const { roomId: lateRoom } = await upsertCloudDocEditorSession(adminDb, {
        docId,
        sessionKey: liveKey3,
        sessionId: 'sess-late-3',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: Date.now() + 3600_000,
        lastSeenAt: Date.now(),
      });
      const lateToken = signCloudDocEditorSessionToken(
        { docId, userId: 'mp2-owner', sessionKey: liveKey3, sessionId: 'sess-late-3', roomId: lateRoom },
        JWT_KEY,
      );
      clientB.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId,
        editorGeneration: 1,
        editorSessionKey: liveKey3,
        editorSessionToken: lateToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      const subAckB = await clientB.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);
      const sockB = await adminDb.queryOne<{ pod_id: string; conn_id: string }>(
        `SELECT pod_id, conn_id FROM cloud_doc_live_sockets WHERE doc_id = $1 LIMIT 1`,
        [docId],
      );
      void subAckB;
      const lateOpId = `op_late_notify_${Date.now()}`;
      await insertPendingCloudDocLiveOp(adminDb, {
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-late-notify',
        expectedVersion: 3,
        requestDigest: 'd-late',
        opId: lateOpId,
        status: 'pending_dispatch',
        editorSessionKey: liveKey3,
        editorRoomId: lateRoom,
        editorGeneration: 1,
        targetPodId: sockB?.pod_id ?? 'pod-b',
        targetConnId: sockB?.conn_id ?? 'conn-b',
        dispatchDeadlineAt: Date.now() - 500,
        resultJson: JSON.stringify({ _target: { sheetName: 'Sheet1', cellRef: 'D1', expectedValue: 'Late', role: 'owner', engine: 'onlyoffice' } }),
        now: Date.now() - 2000,
      });
      await hubB.dispatchCloudDocLiveOp(dbB, {
        docId,
        opId: lateOpId,
        actorUserId: 'mp2-owner',
        editorSessionKey: liveKey3,
        editorRoomId: lateRoom,
        editorGeneration: 1,
        targetPodId: sockB?.pod_id ?? 'pod-b',
        targetConnId: sockB?.conn_id ?? 'conn-b',
        sheetName: 'Sheet1',
        cellRef: 'D1',
        value: 'Late',
        dispatchDeadlineAt: Date.now() - 500,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect((await findCloudDocLiveOpByOpId(adminDb, docId, lateOpId))?.status).toBe('expired_unexecuted');
      expect(clientB.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP && f.opId === lateOpId)).toHaveLength(0);
      clientB.ws.close();

      // Clear sessions -> test idempotencyKey Phase 1 blocked by ONLYOFFICE CommandService c:'info' -> 409 zero DB record,
      // AND P0 #7 atomic single-TX ACL revocation + cross-pod version advance without overwriting committed version bytes!
      await adminDb.execute(`DELETE FROM cloud_doc_live_ops WHERE doc_id = $1 AND status IN ('pending_dispatch', 'dispatched', 'fallback_in_progress', 'outcome_unknown')`, [docId]);
      await adminDb.execute(`DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1`, [docId]);
      cmdServiceHandler = async () => new Response(JSON.stringify({ error: 0, users: ['active-user'] }), { status: 200 });

      const p1Blocked = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 3,
          mediation: 'live_or_save',
          idempotencyKey: 'idem-p1-info-blocked',
          ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: 'FormulaOnly' } }, { command: 'set', path: '/Sheet1/A2', props: { value: 'TwoOps' } }],
        }),
      });
      expect(p1Blocked.status).toBe(409);
      expect(((await p1Blocked.json()) as { error: string }).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);
      expect(await findCloudDocLiveOpByIdempotencyKey(adminDb, docId, 'mp2-owner', 'idem-p1-info-blocked')).toBeNull();
      expect((await getCloudDocById(adminDb, docId))?.write_lease_token ?? null).toBeNull();

      // P0 #7: Concurrent cross-pod version advance & ACL revocation before TX1 FOR UPDATE!
      await upsertCloudDocShare(adminDb, {
        targetKind: 'doc',
        targetId: docId,
        shareMode: 'user',
        targetUserId: 'mp2-bob',
        role: 'editor',
        allowDownload: true,
        createdBy: 'mp2-owner',
      });
      let racedOnce = false;
      const v4Key = buildCloudDocStorageKey('mp2-owner', docId, 4);
      const v4SentinelBytes = await buildModifiedXlsxBytes('Sheet1', 'Z1', 'Version4Sentinel');
      setCloudDocLiveOpsTestFaultHooksForTests({
        onBeforeFallbackTx1Lock: async () => {
          if (racedOnce) return;
          racedOnce = true;
          await storage.write(v4Key, v4SentinelBytes);
          await adminDb.execute(
            `UPDATE cloud_docs SET doc_version = 4, storage_key = $2, size_bytes = $3, content_sha256 = $4 WHERE id = $1`,
            [docId, v4Key, v4SentinelBytes.length, sha256Hex(v4SentinelBytes)],
          );
          await adminDb.execute(
            `UPDATE cloud_doc_shares SET revoked_at = $2 WHERE target_id = $1 AND target_user_id = 'mp2-bob'`,
            [docId, Date.now()],
          );
        },
      });
      cmdServiceHandler = async () => new Response(JSON.stringify({ error: 0, users: [] }), { status: 200 });
      // 1) Revoked user entering TX1 fails atomically with 404 & inserts zero DB op!
      const revokedTx1Res = await fetch(`${podA.baseUrl}/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-bob'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: 'idem-tx1-bob-revoked',
          ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: 'BobBlocked' } }, { command: 'set', path: '/Sheet1/A2', props: { value: 'X' } }],
        }),
      });
      expect(revokedTx1Res.status).toBe(404);
      expect(await findCloudDocLiveOpByIdempotencyKey(adminDb, docId, 'mp2-bob', 'idem-tx1-bob-revoked')).toBeNull();
      // 2) Concurrent version bump 3 -> 4 WITHOUT expectedVersion: TX1 computes v5 storage key atomically (v4SentinelBytes untouched)!
      //    And TX1 sees currentVersion=4 under lock cleanly!
      const tx1VersionCheck = await beginFallbackInProgressTx1({
        db: dbA,
        docId,
        actorUserId: 'mp2-owner',
        idempotencyKey: 'idem-tx1-version-check',
        requestDigest: 'd-tx1-vc',
        opId: `op_tx1_vc_${Date.now()}`,
        leaseExpiresAt: Date.now() + 10_000,
        opsApplied: 2,
      });
      expect(tx1VersionCheck.ok).toBe(true);
      if (tx1VersionCheck.ok) {
        expect(tx1VersionCheck.currentVersion).toBe(4);
        expect(tx1VersionCheck.stagedStorageKey).toMatch(new RegExp(`^mp2-owner/${docId}_v5_[0-9a-f]+$`));
        expect(tx1VersionCheck.stagedStorageKey).not.toBe(v4Key);
        const readV4 = await storage.read(v4Key);
        expect(Buffer.compare(readV4, v4SentinelBytes)).toBe(0);
      }
    } finally {
      setCloudDocLiveOpsTestFaultHooksForTests(null);
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });

  it('enforces real /onlyoffice/config -> DOC_SUBSCRIBE -> POST /ops room-instance binding on same-key reopen and keeps L1 unbound sockets safe (ONLYOFFICE + Collabora)', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);

    try {
      // 1) ONLYOFFICE real /onlyoffice/config -> DOC_SUBSCRIBE -> same-key reopen with lingering WS from Room A
      const ooDocId = `cdoc_e2e_bind_oo_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const v1Key = buildCloudDocStorageKey('mp2-owner', ooDocId, 1);
      await storage.write(v1Key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: ooDocId,
        userId: 'mp2-owner',
        name: 'bind-oo.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: v1Key,
        contentSha256: sha256Hex(blankBytes),
      });

      const cfgA = await fetch(`${podA.baseUrl}/api/cloud-docs/${ooDocId}/onlyoffice/config?mode=edit`, {
        headers: bearer('mp2-owner'),
      });
      expect(cfgA.status).toBe(200);
      const cfgABody = (await cfgA.json()) as {
        editorSessionKey: string;
        editorSessionToken?: string;
        config: { editorConfig: { callbackUrl: string } };
      };
      expect(cfgABody.editorSessionToken).toBeTruthy();
      const cbPathA = new URL(cfgABody.config.editorConfig.callbackUrl).pathname;

      const wsRoomA = await openGlobalWs(podA.baseUrl, podA.wsBase, 'mp2-owner');
      wsRoomA.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId: ooDocId,
        editorGeneration: 1,
        editorSessionKey: cfgABody.editorSessionKey,
        editorSessionToken: cfgABody.editorSessionToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await wsRoomA.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      const sockRowsA = await listActiveCloudDocLiveSockets(adminDb, ooDocId, Date.now());
      expect(sockRowsA).toHaveLength(1);
      const roomA = sockRowsA[0].editor_room_id;
      expect(roomA).toBeTruthy();

      // Unbound L1 socket (no token) AND re-subscribe overwrite (never COALESCE stale editor_room_id)
      const wsUnbound = await openGlobalWs(podB.baseUrl, podB.wsBase, 'mp2-owner');
      wsUnbound.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId: ooDocId,
        editorGeneration: 1,
        editorSessionKey: cfgABody.editorSessionKey,
        editorSessionToken: cfgABody.editorSessionToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await wsUnbound.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);
      wsUnbound.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId: ooDocId,
        editorGeneration: 1,
        editorSessionKey: cfgABody.editorSessionKey,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await new Promise((r) => setTimeout(r, 80));
      const allSocksCheck = await listActiveCloudDocLiveSockets(adminDb, ooDocId, Date.now());
      const unboundRow = allSocksCheck.find((s) => s.pod_id === hubB.currentPodId);
      expect(unboundRow?.editor_room_id ?? null).toBeNull();

      // Close Room A via ONLYOFFICE status=4 callback, KEEPING wsRoomA open!
      const ooSecret = resolveOnlyOfficeJwtSecret(envA);
      const closeAPayload = { status: 4, key: cfgABody.editorSessionKey };
      const closeARes = await fetch(`${podA.baseUrl}${cbPathA}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...closeAPayload, token: signJwt(closeAPayload, ooSecret, 300) }),
      });
      expect(closeARes.status).toBe(200);

      // Reopen Room B with the EXACT SAME documentKey via /onlyoffice/config
      const cfgB = await fetch(`${podB.baseUrl}/api/cloud-docs/${ooDocId}/onlyoffice/config?mode=edit`, {
        headers: bearer('mp2-owner'),
      });
      expect(cfgB.status).toBe(200);
      const cfgBBody = (await cfgB.json()) as {
        editorSessionKey: string;
        editorSessionToken?: string;
        config: { editorConfig: { callbackUrl: string } };
      };
      expect(cfgBBody.editorSessionKey).toBe(cfgABody.editorSessionKey);
      expect(cfgBBody.editorSessionToken).toBeTruthy();
      const cbPathB = new URL(cfgBBody.config.editorConfig.callbackUrl).pathname;

      const wsRoomB = await openGlobalWs(podB.baseUrl, podB.wsBase, 'mp2-owner');
      wsRoomB.ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
        docId: ooDocId,
        editorGeneration: 1,
        editorSessionKey: cfgBBody.editorSessionKey,
        editorSessionToken: cfgBBody.editorSessionToken,
        engine: 'onlyoffice',
        mode: 'edit',
      }));
      await wsRoomB.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

      const sockRowsB = await listActiveCloudDocLiveSockets(adminDb, ooDocId, Date.now());
      const boundB = sockRowsB.find((s) => s.editor_room_id && s.editor_room_id !== roomA);
      expect(boundB?.editor_room_id).toBeTruthy();

      let forcesaveSavedBytes = blankBytes;
      cmdServiceHandler = async (_url, init) => {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { c?: string; userdata?: string };
        if (reqBody.c === 'forcesave' && reqBody.userdata) {
          forcesaveSavedBytes = await buildModifiedXlsxBytes('Sheet1', 'B2', 'RoomB-Only');
          ooDownloadHandler = async () => new Response(forcesaveSavedBytes, { status: 200 });
          const p = {
            status: 6,
            key: cfgBBody.editorSessionKey,
            url: 'http://onlyoffice:80/cache/files/download?room=b',
            userdata: reqBody.userdata,
          };
          void fetch(`${podA.baseUrl}${cbPathB}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...p, token: signJwt(p, ooSecret, 300) }),
          });
        }
        return new Response(JSON.stringify({ error: 0 }), { status: 200 });
      };

      // Reject forged ACK from stale wsRoomA and unbound wsUnbound; accept only wsRoomB ACK
      wsRoomB.ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
          wsRoomA.ws.send(JSON.stringify({
            type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
            docId: ooDocId,
            opId: msg.opId,
            editorGeneration: 1,
            applied: false,
            reason: 'rejected_before_apply',
          }));
          wsUnbound.ws.send(JSON.stringify({
            type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
            docId: ooDocId,
            opId: msg.opId,
            editorGeneration: 1,
            applied: true,
          }));
          setTimeout(() => {
            wsRoomB.ws.send(JSON.stringify({
              type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
              docId: ooDocId,
              opId: msg.opId,
              editorGeneration: 1,
              applied: true,
            }));
          }, 30);
        }
      });

      const opResOO = await fetch(`${podA.baseUrl}/api/cloud-docs/${ooDocId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'RoomB-Only' } }],
        }),
      });
      expect(opResOO.status).toBe(200);
      const opBodyOO = (await opResOO.json()) as { ok: boolean; syncMode: string; opId: string };
      expect(opBodyOO.ok).toBe(true);
      expect(opBodyOO.syncMode).toBe('phase2_live');
      expect((await findCloudDocLiveOpByOpId(adminDb, ooDocId, opBodyOO.opId))?.status).toBe('applied_live');
      expect(wsRoomA.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);
      expect(wsUnbound.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);
      expect(wsRoomB.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(1);
      // L1 subscriber still gets CLOUD_DOC_UPDATED broadcast
      await wsUnbound.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED);

      // The stale and unbound sockets must never be chosen for L2.
      // A native flush refusal fences the Phase 1 fallback safely.
      wsRoomB.ws.close();
      await new Promise((r) => setTimeout(r, 80));
      cmdServiceHandler = async (_url, init) => Response.json(
        JSON.parse(String(init?.body)).c === 'info' ? { error: 0, users: ['mp2-owner'] } : { error: 6 },
      );
      const noRoomSockOps = await fetch(`${podA.baseUrl}/api/cloud-docs/${ooDocId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          mediation: 'live_or_save',
          ops: [{ command: 'set', path: '/Sheet1/B3', props: { value: 'MustNotGuess' } }],
        }),
      });
      expect(noRoomSockOps.status).toBe(409);
      expect(((await noRoomSockOps.json()) as { error: string }).error).toBe(CLOUD_DOC_ERROR_CODES.EDITOR_SESSION_ACTIVE);
      expect(wsRoomA.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);
      expect(wsUnbound.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);
      wsRoomA.ws.close();
      wsUnbound.ws.close();
      cmdServiceHandler = async () => Response.json({ error: 1 });

      // 2) Collabora real /onlyoffice/config -> LOCK -> DOC_SUBSCRIBE -> same-fileId reopen with lingering WS
      const { envA: cEnvA, envB: cEnvB, hubA: cHubA, hubB: cHubB } = setupPods({
        OFFICE_ENGINE: 'collabora',
        ONLYOFFICE_ENABLED: 'false',
        COLLABORA_ENABLED: 'true',
        COLLABORA_PUBLIC_URL: 'https://cool.im.codes',
        COLLABORA_INTERNAL_URL: 'http://collabora:9980',
        COLLABORA_WOPI_HOST_URL: 'https://app.im.codes',
        COLLABORA_WOPI_SECRET: 'multipod-wopi-e2e-secret-32c!!',
        COLLABORA_CALC_L2_VERIFIED: 'true',
        COLLABORA_CALC_L2_VERIFIED_VERSION: '26.04.6.2',
      });
      await cHubA.start(dbUrl, dbA);
      await cHubB.start(dbUrl, dbB);
      const cPodA = await attachPodHttpAndWs(dbA, cEnvA, storage, cHubA);
      const cPodB = await attachPodHttpAndWs(dbB, cEnvB, storage, cHubB);

      collaboraCapsHandler = async () =>
        new Response(
          JSON.stringify({
            productName: 'Collabora Online',
            productVersion: '26.04.6.2',
            hasWopiAccessCheck: true,
            imcodesCalcL2: { targetConfirm: true, extendedData: true, atomicCellWrite: true, saveRespCorrelation: true },
          }),
          { status: 200 },
        );

      try {
        const cDocId = `cdoc_e2e_bind_cool_${Date.now()}`;
        const cKeyV1 = buildCloudDocStorageKey('mp2-owner', cDocId, 1);
        await storage.write(cKeyV1, blankBytes);
        await insertCloudDoc(adminDb, {
          id: cDocId,
          userId: 'mp2-owner',
          name: 'bind-cool.xlsx',
          ext: '.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeBytes: blankBytes.length,
          storageKey: cKeyV1,
          contentSha256: sha256Hex(blankBytes),
        });

        const cCfgA = await fetch(`${cPodA.baseUrl}/api/cloud-docs/${cDocId}/onlyoffice/config?mode=edit`, {
          headers: bearer('mp2-owner'),
        });
        expect(cCfgA.status).toBe(200);
        const cCfgABody = (await cCfgA.json()) as {
          editorSessionKey: string;
          editorSessionToken?: string;
          wopiAccessToken: string;
        };
        expect(cCfgABody.editorSessionToken).toBeTruthy();
        await fetch(
          `${cPodA.baseUrl}/api/wopi/files/${encodeURIComponent(cCfgABody.editorSessionKey)}?access_token=${encodeURIComponent(cCfgABody.wopiAccessToken)}`,
          { method: 'POST', headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-c-room1' } },
        );

        const wsCoolA = await openGlobalWs(cPodA.baseUrl, cPodA.wsBase, 'mp2-owner');
        wsCoolA.ws.send(JSON.stringify({
          type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
          docId: cDocId,
          editorGeneration: 1,
          editorSessionKey: cCfgABody.editorSessionKey,
          editorSessionToken: cCfgABody.editorSessionToken,
          engine: 'collabora',
          mode: 'edit',
        }));
        await wsCoolA.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

        // Close Room 1 via UNLOCK while keeping wsCoolA open
        await fetch(
          `${cPodA.baseUrl}/api/wopi/files/${encodeURIComponent(cCfgABody.editorSessionKey)}?access_token=${encodeURIComponent(cCfgABody.wopiAccessToken)}`,
          { method: 'POST', headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-c-room1' } },
        );

        // Reopen Room 2 with the exact same fileId
        const cCfgB = await fetch(`${cPodB.baseUrl}/api/cloud-docs/${cDocId}/onlyoffice/config?mode=edit`, {
          headers: bearer('mp2-owner'),
        });
        expect(cCfgB.status).toBe(200);
        const cCfgBBody = (await cCfgB.json()) as {
          editorSessionKey: string;
          editorSessionToken?: string;
          wopiAccessToken: string;
        };
        expect(cCfgBBody.editorSessionKey).toBe(cCfgABody.editorSessionKey);
        expect(cCfgBBody.editorSessionToken).toBeTruthy();
        await fetch(
          `${cPodB.baseUrl}/api/wopi/files/${encodeURIComponent(cCfgBBody.editorSessionKey)}?access_token=${encodeURIComponent(cCfgBBody.wopiAccessToken)}`,
          { method: 'POST', headers: { 'X-WOPI-Override': 'LOCK', 'X-WOPI-Lock': 'lock-c-room2' } },
        );

        const wsCoolB = await openGlobalWs(cPodB.baseUrl, cPodB.wsBase, 'mp2-owner');
        wsCoolB.ws.send(JSON.stringify({
          type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE,
          docId: cDocId,
          editorGeneration: 1,
          editorSessionKey: cCfgBBody.editorSessionKey,
          editorSessionToken: cCfgBBody.editorSessionToken,
          engine: 'collabora',
          mode: 'edit',
        }));
        await wsCoolB.waitForFrame((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK);

        const cSavedBytes = await buildModifiedXlsxBytes('Sheet1', 'C2', 'Cool-Room2');
        wsCoolB.ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP) {
            void fetch(
              `${cPodA.baseUrl}/api/wopi/files/${encodeURIComponent(cCfgBBody.editorSessionKey)}/contents?access_token=${encodeURIComponent(cCfgBBody.wopiAccessToken)}`,
              {
                method: 'POST',
                headers: {
                  'X-WOPI-Override': 'PUT',
                  'X-WOPI-Lock': 'lock-c-room2',
                  'X-COOL-WOPI-ExtendedData': `imcodesOpId=${msg.opId}`,
                },
                body: cSavedBytes,
              },
            ).then(() => {
              wsCoolB.ws.send(JSON.stringify({
                type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK,
                docId: cDocId,
                opId: msg.opId,
                editorGeneration: 1,
                applied: true,
              }));
            });
          }
        });

        const opResCool = await fetch(`${cPodA.baseUrl}/api/cloud-docs/${cDocId}/ops`, {
          method: 'POST',
          headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: 1,
            mediation: 'live_or_save',
            ops: [{ command: 'set', path: '/Sheet1/C2', props: { value: 'Cool-Room2' } }],
          }),
        });
        expect(opResCool.status).toBe(200);
        const opBodyCool = (await opResCool.json()) as { ok: boolean; syncMode: string; opId: string };
        expect(opBodyCool.ok).toBe(true);
        expect(opBodyCool.syncMode).toBe('phase2_live');
        expect((await findCloudDocLiveOpByOpId(adminDb, cDocId, opBodyCool.opId))?.status).toBe('applied_live');
        expect(wsCoolA.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(0);
        expect(wsCoolB.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP)).toHaveLength(1);
        wsCoolA.ws.close();
        wsCoolB.ws.close();
      } finally {
        collaboraCapsHandler = null;
        await cPodA.close();
        await cPodB.close();
        await cHubA.stop();
        await cHubB.stop();
      }
    } finally {
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });

  it('preserves P1 refresh, close, and write-fence unblocking for pre-125 legacy sessions and locks (room_id IS NULL / lock_instance_id IS NULL) without disturbing new room instances', async () => {
    const { envA, envB, hubA, hubB } = setupPods();
    await hubA.start(dbUrl, dbA);
    await hubB.start(dbUrl, dbB);
    const podA = await attachPodHttpAndWs(dbA, envA, storage, hubA);
    const podB = await attachPodHttpAndWs(dbB, envB, storage, hubB);

    try {
      // 1) Legacy 124 ONLYOFFICE session (room_id IS NULL): status=1 refresh, status=4 / status=2 clear fence & isolate room_id IS NOT NULL
      const ooLegacyDocId = `cdoc_leg124_oo_${Date.now()}`;
      const blankBytes = await buildBlankDocumentBytes('.xlsx');
      const ooV1Key = buildCloudDocStorageKey('mp2-owner', ooLegacyDocId, 1);
      await storage.write(ooV1Key, blankBytes);
      await insertCloudDoc(adminDb, {
        id: ooLegacyDocId,
        userId: 'mp2-owner',
        name: 'legacy-124-oo.xlsx',
        ext: '.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sizeBytes: blankBytes.length,
        storageKey: ooV1Key,
        contentSha256: sha256Hex(blankBytes),
      });

      const ooKey = computeCloudDocDocumentKey(ooLegacyDocId, 1);
      const oldExp = Date.now() + 60_000;
      await adminDb.execute(
        `INSERT INTO cloud_doc_editor_sessions (
           doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at
         ) VALUES ($1, $2, 'sess-leg124-oo', 'onlyoffice', 'room_active', NULL, 1, $3, $4)`,
        [ooLegacyDocId, ooKey, oldExp, Date.now() - 10_000],
      );
      // Coexisting 125+ room_id IS NOT NULL row sharing the exact same session_key (must remain untouched by legacy close)
      const { roomId: keptOoRoom } = await upsertCloudDocEditorSession(adminDb, {
        docId: ooLegacyDocId,
        sessionKey: ooKey,
        sessionId: 'sess-new125-oo',
        engine: 'onlyoffice',
        status: 'room_active',
        expiresAt: oldExp,
        lastSeenAt: Date.now() - 5000,
      });

      const ooSecret = resolveOnlyOfficeJwtSecret(envA);
      const legacyToken = signCloudDocOnlyOfficeToken(
        {
          cloudDocId: ooLegacyDocId,
          userId: 'mp2-owner',
          actorName: 'Owner',
          docVersion: 1,
          documentKey: ooKey,
          sessionId: 'sess-leg124-oo',
        },
        JWT_KEY,
        3600,
      );

      // status=1 refreshes ONLY the legacy NULL-room row while keeping room_id NULL and keeping sess-new125-oo untouched
      const s1Payload = { status: 1, key: ooKey };
      const s1Res = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${legacyToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...s1Payload, token: signJwt(s1Payload, ooSecret, 300) }),
      });
      expect(s1Res.status).toBe(200);
      const legAfterS1 = await getCloudDocEditorSessionById(adminDb, ooLegacyDocId, ooKey, 'sess-leg124-oo');
      expect(legAfterS1?.room_id ?? null).toBeNull();
      expect(Number(legAfterS1?.expires_at ?? 0)).toBeGreaterThan(oldExp);
      const newAfterS1 = await getCloudDocEditorSessionById(adminDb, ooLegacyDocId, ooKey, 'sess-new125-oo');
      expect(Number(newAfterS1?.expires_at ?? 0)).toBe(oldExp);

      // status=4 deletes legacy NULL-room row with ZERO L2 proof and leaves keptOoRoom active
      const s4Payload = { status: 4, key: ooKey };
      const s4Res = await fetch(`${podB.baseUrl}/api/cloud-docs/onlyoffice/callback/${legacyToken}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...s4Payload, token: signJwt(s4Payload, ooSecret, 300) }),
      });
      expect(s4Res.status).toBe(200);
      expect(await getCloudDocEditorSessionById(adminDb, ooLegacyDocId, ooKey, 'sess-leg124-oo')).toBeNull();
      expect((await getCloudDocEditorSessionById(adminDb, ooLegacyDocId, ooKey, 'sess-new125-oo'))?.status).toBe('room_active');
      expect(keptOoRoom).toBeTruthy();

      // Remove sess-new125-oo and insert a sole legacy NULL-room session for status=2 final save P1 fence clear check
      await adminDb.execute(`DELETE FROM cloud_doc_editor_sessions WHERE doc_id = $1`, [ooLegacyDocId]);
      await adminDb.execute(
        `INSERT INTO cloud_doc_editor_sessions (
           doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at
         ) VALUES ($1, $2, 'sess-leg124-oo2', 'onlyoffice', 'room_active', NULL, 1, $3, $4)`,
        [ooLegacyDocId, ooKey, Date.now() + 3600_000, Date.now()],
      );
      cmdServiceHandler = async (_url, init) => Response.json(
        JSON.parse(String(init?.body)).c === 'info' ? { error: 0, users: ['mp2-owner'] } : { error: 6 },
      );
      const blockedBeforeSave = await fetch(`${podA.baseUrl}/api/cloud-docs/${ooLegacyDocId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: 1,
          ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: '=1+1' } }],
        }),
      });
      expect(blockedBeforeSave.status).toBe(409);

      const legacyToken2 = signCloudDocOnlyOfficeToken(
        {
          cloudDocId: ooLegacyDocId,
          userId: 'mp2-owner',
          actorName: 'Owner',
          docVersion: 1,
          documentKey: ooKey,
          sessionId: 'sess-leg124-oo2',
        },
        JWT_KEY,
        3600,
      );
      const ooSavedV2Bytes = await buildModifiedXlsxBytes('Sheet1', 'A1', 'LegacySavedV2');
      ooDownloadHandler = async () => new Response(ooSavedV2Bytes, { status: 200 });
      const s2Payload = { status: 2, key: ooKey, url: 'http://onlyoffice:80/cache/files/download?leg=124' };
      const s2Res = await fetch(`${podA.baseUrl}/api/cloud-docs/onlyoffice/callback/${legacyToken2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...s2Payload, token: signJwt(s2Payload, ooSecret, 300) }),
      });
      expect(s2Res.status).toBe(200);
      expect(await listActiveCloudDocEditorSessions(adminDb, ooLegacyDocId, Date.now())).toHaveLength(0);
      const l2OpsAfterLegacyOo = await adminDb.query<{ op_id: string }>(`SELECT op_id FROM cloud_doc_live_ops WHERE doc_id = $1`, [ooLegacyDocId]);
      expect(l2OpsAfterLegacyOo).toHaveLength(0);
      // P1 write fence is now cleared! Verify real P1 ops commit cleanly (using scoped fake OFFICECLI_BIN).
      const prevOfficeCliBin = process.env.OFFICECLI_BIN;
      const fakeOcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-oc-leg124-'));
      const fakeOcBin = path.join(fakeOcDir, 'officecli-ok.sh');
      fs.writeFileSync(
        fakeOcBin,
        [
          '#!/usr/bin/env sh',
          'if [ "$1" = "batch" ]; then cat >/dev/null; echo \'{"success":true,"data":{"summary":{"succeeded":1}}}\'; exit 0; fi',
          'if [ "$1" = "validate" ]; then echo \'{"success":true,"data":{"count":0}}\'; exit 0; fi',
          'exit 0',
        ].join('\n'),
        { mode: 0o755 },
      );
      process.env.OFFICECLI_BIN = fakeOcBin;
      try {
        cmdServiceHandler = async () => Response.json({ error: 1 });
        const p1AfterOoLegacy = await fetch(`${podA.baseUrl}/api/cloud-docs/${ooLegacyDocId}/ops`, {
          method: 'POST',
          headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            expectedVersion: 2,
            ops: [{ command: 'set', path: '/Sheet1/B1', props: { value: '=1+1' } }],
          }),
        });
        expect(p1AfterOoLegacy.status).toBe(200);

        // 2) Legacy 124 Collabora lock + session (lock_instance_id IS NULL / room_id IS NULL): REFRESH_LOCK & UNLOCK P1 compat
        const { envA: cEnvA, hubA: cHubA } = setupPods({
          OFFICE_ENGINE: 'collabora',
          ONLYOFFICE_ENABLED: 'false',
          COLLABORA_ENABLED: 'true',
          COLLABORA_PUBLIC_URL: 'https://cool.im.codes',
          COLLABORA_INTERNAL_URL: 'http://collabora:9980',
          COLLABORA_WOPI_HOST_URL: 'https://app.im.codes',
          COLLABORA_WOPI_SECRET: 'multipod-wopi-legacy-secret-32!!',
        });
        await cHubA.start(dbUrl, dbA);
        const cPodA = await attachPodHttpAndWs(dbA, cEnvA, storage, cHubA);
        try {
          const coolLegDocId = `cdoc_leg124_cool_${Date.now()}`;
          const coolV1Key = buildCloudDocStorageKey('mp2-owner', coolLegDocId, 1);
          await storage.write(coolV1Key, blankBytes);
          await insertCloudDoc(adminDb, {
            id: coolLegDocId,
            userId: 'mp2-owner',
            name: 'legacy-124-cool.xlsx',
            ext: '.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sizeBytes: blankBytes.length,
            storageKey: coolV1Key,
            contentSha256: sha256Hex(blankBytes),
          });
          const fileId = buildWopiCloudDocFileId(coolLegDocId);
          const legExp = Date.now() + 60_000;
          await adminDb.execute(
            `INSERT INTO cloud_doc_wopi_locks (
               file_id, doc_id, lock_id, lock_instance_id, expires_at, updated_at, base_version
             ) VALUES ($1, $2, 'lock-legacy-124', NULL, $3, $4, 1)`,
            [fileId, coolLegDocId, legExp, Date.now()],
          );
          await adminDb.execute(
            `INSERT INTO cloud_doc_editor_sessions (
               doc_id, session_key, session_id, engine, status, room_id, policy_v, expires_at, last_seen_at
             ) VALUES ($1, $2, 'sess-leg124-cool', 'collabora', 'room_active', NULL, 1, $3, $4)`,
            [coolLegDocId, fileId, legExp, Date.now() - 10_000],
          );

          const wopiLegToken = issueWopiAccessCredential(
            {
              sourceKind: 'cloud_doc',
              fileId,
              cloudDocId: coolLegDocId,
              baseDocVersion: 1,
              sessionKey: fileId,
              sessionId: 'sess-leg124-cool',
              userId: 'mp2-owner',
              actorId: 'mp2-owner',
              actorName: 'Owner',
              canWrite: true,
              allowDownload: true,
            },
            cEnvA,
            3600,
          ).accessToken;

          // A recent native WOPI lock still fences writes during the reconnect grace period.
          const coolBlocked = await fetch(`${cPodA.baseUrl}/api/cloud-docs/${coolLegDocId}/ops`, {
            method: 'POST',
            headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedVersion: 1,
              ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: '=2+2' } }],
            }),
          });
          expect(coolBlocked.status).toBe(409);

          // REFRESH_LOCK refreshes legacy NULL-room session and lock
          const refreshRes = await fetch(
            `${cPodA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiLegToken)}`,
            { method: 'POST', headers: { 'X-WOPI-Override': 'REFRESH_LOCK', 'X-WOPI-Lock': 'lock-legacy-124' } },
          );
          expect(refreshRes.status).toBe(200);
          const coolSessRefreshed = await getCloudDocEditorSessionById(adminDb, coolLegDocId, fileId, 'sess-leg124-cool');
          expect(coolSessRefreshed?.room_id ?? null).toBeNull();
          expect(Number(coolSessRefreshed?.expires_at ?? 0)).toBeGreaterThan(legExp);

          // UNLOCK clears legacy wopi_locks + NULL-room session, emits 0 L2 proofs, and unblocks P1
          const unlockRes = await fetch(
            `${cPodA.baseUrl}/api/wopi/files/${encodeURIComponent(fileId)}?access_token=${encodeURIComponent(wopiLegToken)}`,
            { method: 'POST', headers: { 'X-WOPI-Override': 'UNLOCK', 'X-WOPI-Lock': 'lock-legacy-124' } },
          );
          expect(unlockRes.status).toBe(200);
          expect(await listActiveWopiLocksForDoc(adminDb, coolLegDocId, Date.now())).toHaveLength(0);
          expect(await listActiveCloudDocEditorSessions(adminDb, coolLegDocId, Date.now())).toHaveLength(0);
          expect(await adminDb.query(`SELECT op_id FROM cloud_doc_live_ops WHERE doc_id = $1`, [coolLegDocId])).toHaveLength(0);

          const p1AfterCoolLegacy = await fetch(`${cPodA.baseUrl}/api/cloud-docs/${coolLegDocId}/ops`, {
            method: 'POST',
            headers: { ...bearer('mp2-owner'), 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedVersion: 1,
              ops: [{ command: 'set', path: '/Sheet1/B1', props: { value: '=2+2' } }],
            }),
          });
          expect(p1AfterCoolLegacy.status).toBe(200);
        } finally {
          await cPodA.close();
          await cHubA.stop();
        }
      } finally {
        if (prevOfficeCliBin === undefined) delete process.env.OFFICECLI_BIN;
        else process.env.OFFICECLI_BIN = prevOfficeCliBin;
        fs.rmSync(fakeOcDir, { recursive: true, force: true });
      }
    } finally {
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  });
});
