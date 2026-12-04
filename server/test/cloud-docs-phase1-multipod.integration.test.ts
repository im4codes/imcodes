/**
 * Real PostgreSQL + multi-pod integration tests for Phase 1 Cloud Docs concurrency fence,
 * Stage-A/B drain gate, opaque DB-backed doc-ws tickets, cross-pod PG LISTEN/NOTIFY,
 * automatic PG disconnect reconnect + doc.resync, and live ACL 4003 enforcement.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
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
  createCloudDocFolder,
  deleteCloudDocFolderTree,
  deleteCloudDocRecord,
  insertCloudDoc,
  isCloudDocWopiDbLocksReady,
  setCloudDocWopiDbLocksReady,
  upsertCloudDocShare,
  upsertCloudDocLiveSocket,
  getCloudDocById,
  getCloudDocEditorSessionById,
  listActiveCloudDocLiveSockets,
  listActiveWopiLocksForDoc,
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
import { CLOUD_DOC_ERROR_CODES, CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS, ONLYOFFICE_DOC_WS_PATH } from '../../shared/cloud-docs.js';
import {
  GLOBAL_TASK_MODE_MSG,
  GLOBAL_TASK_TICKET_PATH,
  GLOBAL_TASK_WS_PATH,
} from '../../shared/global-task-mode.js';
import { verifyJwt } from '../src/security/crypto.js';
import { OFFICE_ENGINE_DEFAULTS } from '../../shared/office-engine.js';
import {
  setCloudDocLiveOpsTestFaultHooksForTests,
  signCloudDocEditorSessionToken,
  verifyCloudDocEditorSessionToken,
} from '../src/services/cloud-doc-live-ops.js';
import { buildCloudDocBytesFromContent, extractCloudDocContent } from '../src/services/cloud-doc-content.js';
import { handleWopiGetFile } from '../src/routes/wopi.js';
import { buildWopiCloudDocFileId, issueWopiAccessCredential } from '../src/services/collabora-wopi.js';

const podScope = new AsyncLocalStorage<string>();

// Both apps share a Vitest worker. Keep the real mutex, but give each simulated
// pod its own lock keys so only PostgreSQL can coordinate across the two pods.
vi.mock('../src/services/cloud-doc-commit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/cloud-doc-commit.js')>();
  return {
    ...actual,
    lockCloudDocCommit<T>(docId: string, fn: () => Promise<T>) {
      const pod = podScope.getStore();
      return actual.lockCloudDocCommit(pod ? `${pod}:${docId}` : docId, fn);
    },
  };
});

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
  let editedMarkdown: string | null = null;
  let editedDocx: Buffer | null = null;

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL!;
    adminDb = createDatabase(url);
    await runMigrations(adminDb);
    dbA = createDatabase(url);
    dbB = createDatabase(url);

    await createUser(adminDb, 'mp-owner', 'mp_owner', 'Owner');
    await createUser(adminDb, 'mp-bob', 'mp_bob', 'Bob');
    await createUser(adminDb, 'mp-carol', 'mp_carol', 'Carol');
    await adminDb.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, created_at)
       VALUES ($1, $2, 'MP Server', $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      ['mp-srv-1', 'mp-owner', sha256Hex('mp-srv-secret'), Date.now()],
    );

    origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(commandFetch);
  });

  async function commandFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (editedMarkdown !== null && targetUrl.endsWith('/cache/files/native-flush.md')) {
      return new Response(editedMarkdown);
    }
    if (editedDocx && targetUrl.endsWith('/cache/files/native-flush.docx')) {
      return new Response(editedDocx);
    }
    if (targetUrl.includes('/coauthoring/CommandService.ashx') && cmdServiceHandler) {
      return cmdServiceHandler(targetUrl, init);
    }
    return origFetch(input, init);
  }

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
    editedMarkdown = null;
    editedDocx = null;
    setCloudDocLiveOpsTestFaultHooksForTests(null);
    vi.spyOn(globalThis, 'fetch').mockImplementation(commandFetch);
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

  function installMockOfficeCli() {
    const officeCli = path.join(tmpDir, 'officecli-success.sh');
    fs.writeFileSync(officeCli, [
      '#!/usr/bin/env sh',
      'if [ "$1" = "batch" ]; then cat >/dev/null; echo \'{"success":true,"data":{"summary":{"succeeded":1}}}\'; exit 0; fi',
      'if [ "$1" = "validate" ]; then echo \'{"success":true,"data":{"count":0}}\'; exit 0; fi',
      'exit 1',
    ].join('\n'), { mode: 0o755 });
    process.env.OFFICECLI_BIN = officeCli;
  }

  it('admits default ops on the migration seed and honors an explicit database rollback across pods', async () => {
    const docId = 'cdoc_default_rollout';
    const storageKey = buildCloudDocStorageKey('mp-owner', docId, 1);
    const initialBytes = await buildBlankDocumentBytes('.docx');
    const written = await storage.write(storageKey, initialBytes);
    await insertCloudDoc(adminDb, {
      id: docId,
      userId: 'mp-owner',
      folderId: null,
      name: 'Default rollout.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: written.sizeBytes,
      contentSha256: written.sha256,
      storageKey,
    });

    // Reproduce migration 124's initial row in the shared integration DB.
    await setCloudDocWopiDbLocksReady(adminDb, false, 0);
    expect(await isCloudDocWopiDbLocksReady(dbA)).toBe(true);

    installMockOfficeCli();

    const postOps = (db: Database, flag: string | undefined) => {
      const env = makeEnv(db, { OFFICE_ENGINE: 'none', ONLYOFFICE_ENABLED: 'false' });
      if (flag === undefined) delete env.CLOUD_DOC_AI_WRITES_ENABLED;
      else env.CLOUD_DOC_AI_WRITES_ENABLED = flag;
      const app = buildApp(env, { cloudDocStorage: storage });
      return app.request(`/api/cloud-docs/${docId}/ops`, {
        method: 'POST',
        headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'new paragraph' } }] }),
      });
    };

    let docVersion = 1;
    for (const flag of [undefined, '   ', ' TRUE ', '1']) {
      const response = await postOps(dbA, flag);
      expect(response.status).toBe(200);
      docVersion += 1;
      expect(await response.json()).toMatchObject({
        doc: { docVersion },
        opsApplied: 1,
        validation: { ok: true },
      });
    }

    await setCloudDocWopiDbLocksReady(adminDb, false);
    expect(await isCloudDocWopiDbLocksReady(dbB)).toBe(false);
    const rolledBack = await postOps(dbB, undefined);
    expect(rolledBack.status).toBe(503);
    expect(await rolledBack.json()).toEqual({ error: CLOUD_DOC_ERROR_CODES.AI_WRITES_DRAINING });
  });

  async function seedMarkdown(docId: string) {
    const storageKey = buildCloudDocStorageKey('mp-owner', docId, 1);
    const bytes = await storage.write(storageKey, Buffer.from('# Initial content'));
    await insertCloudDoc(adminDb, {
      id: docId, userId: 'mp-owner', folderId: null, name: 'Notes.md', ext: '.md', mimeType: 'text/markdown',
      storageKey, sizeBytes: bytes.sizeBytes, contentSha256: bytes.sha256,
    });
    await setCloudDocWopiDbLocksReady(adminDb, true);
  }

  async function admitEditor(app: ReturnType<typeof buildApp>, docId: string, userId = 'mp-owner') {
    const response = await app.request(`/api/cloud-docs/${docId}/onlyoffice/config?mode=edit`, { headers: bearer(userId) });
    expect(response.status).toBe(200);
    const config = await response.json() as {
      editorSessionToken: string;
      config: { document: { url: string }; editorConfig: { callbackUrl: string } };
    };
    const claims = verifyCloudDocEditorSessionToken(config.editorSessionToken, JWT_KEY);
    expect(claims).not.toBeNull();
    return {
      claims: claims!, token: config.editorSessionToken,
      filePath: new URL(config.config.document.url).pathname,
      callbackPath: new URL(config.config.editorConfig.callbackUrl).pathname,
    };
  }

  const writeContent = (
    app: ReturnType<typeof buildApp>, docId: string,
    body: { content: string; mode?: 'append'; expectedVersion?: number } = { content: '# Written after leaving' },
  ) => app.request(`/api/cloud-docs/${docId}/content`, {
    method: 'PUT',
    headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  type TestEditor = Awaited<ReturnType<typeof admitEditor>>;

  function releaseEditor(app: ReturnType<typeof buildApp>, editor: TestEditor) {
    return app.request(`/api/cloud-docs/${editor.claims.docId}/editor-session/release`, {
      method: 'POST', headers: { ...bearer(editor.claims.userId), 'Content-Type': 'application/json' },
      body: JSON.stringify({ editorSessionToken: editor.token }),
    });
  }

  function postEditorCallback(
    app: ReturnType<typeof buildApp>,
    editor: TestEditor,
    payload: { status: number; url?: string; userdata?: string; users?: string[]; actions?: { type: number; userid: string }[] },
  ) {
    const token = signJwt({ key: editor.claims.sessionKey, ...payload }, OO_SECRET, 300);
    return app.request(editor.callbackPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
  }

  it.each([false, true])('serializes concurrent HTTP/WS leaves and signed presence across pods (join during probe=%s)', async (joinDuringProbe) => {
    const docId = 'cdoc_mp_concurrent_leaves_' + joinDuringProbe;
    await seedMarkdown(docId);
    for (const userId of ['mp-bob', 'mp-carol']) {
      await upsertCloudDocShare(adminDb, {
        targetKind: 'doc', targetId: docId, shareMode: 'user', targetUserId: userId,
        role: 'editor', allowDownload: true, createdBy: 'mp-owner',
      });
    }
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage, globalTaskHub: new GlobalTaskHub() });
    const hubB = new GlobalTaskHub();
    const podB = await podScope.run('B', () => attachPodHttpAndWs(dbB, makeEnv(dbB), storage, hubB));
    const { app: b } = podB;
    const probeStarted = Promise.withResolvers<void>();
    const respondToProbe = Promise.withResolvers<void>();
    let roomClosures = 0;
    setCloudDocLiveOpsTestFaultHooksForTests({
      onBeforeRoomCloseSql: async (_tx, closingDoc) => {
        if (closingDoc === docId) roomClosures++;
      },
    });
    const ticket = signJwt({ sub: 'mp-bob' }, JWT_KEY, 60);
    const bobWs = new WebSocket(`${podB.wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket)}`);
    let departures: Promise<Response[]> | undefined;
    try {
      await new Promise<void>((resolve, reject) => { bobWs.once('open', resolve); bobWs.once('error', reject); });
      const [owner, bob] = await Promise.all([admitEditor(a, docId), admitEditor(b, docId, 'mp-bob')]);
      expect(bob.claims.roomId).toBe(owner.claims.roomId);
      const opened = await Promise.all([a.request(owner.filePath), b.request(bob.filePath)]);
      expect(opened.map((response) => response.status)).toEqual([200, 200]);
      bobWs.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId, mode: 'edit', engine: 'onlyoffice',
        editorSessionKey: bob.claims.sessionKey, editorSessionToken: bob.token, editorGeneration: 1,
      }));
      await vi.waitFor(async () => {
        expect((await listActiveCloudDocLiveSockets(dbA, docId)).map((socket) => socket.editor_session_id))
          .toEqual([bob.claims.sessionId]);
      });

      cmdServiceHandler = async (_url, init) => {
        expect(JSON.parse(String(init?.body)).c).toBe('info');
        probeStarted.resolve();
        await respondToProbe.promise;
        return Response.json({ error: 0, users: [] });
      };
      const unsubscribe = new Promise<void>((resolve, reject) => bobWs.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE, docId, releaseSession: true, editorSessionToken: bob.token,
      }), (error) => error ? reject(error) : resolve()));
      departures = Promise.all([
        podScope.run('A', () => releaseEditor(a, owner)),
        podScope.run('B', () => releaseEditor(b, bob)),
        postEditorCallback(b, owner, { status: 1, users: ['mp-bob'], actions: [{ type: 0, userid: 'mp-owner' }] }),
        unsubscribe,
      ]).then(([ownerExit, bobExit, presence]) => [ownerExit, bobExit, presence]);
      await Promise.race([
        probeStarted.promise,
        departures.then(() => { throw new Error('Both releases completed without the empty-room probe'); }),
      ]);
      expect(roomClosures).toBe(0);

      const joining = joinDuringProbe ? await admitEditor(b, docId, 'mp-carol') : null;
      if (joining) {
        expect(joining.claims.sessionKey).toBe(owner.claims.sessionKey);
        expect(joining.claims.roomId).toBe(owner.claims.roomId);
        expect((await b.request(joining.filePath)).status).toBe(200);
        const latePresence = await postEditorCallback(a, owner, {
          status: 1, users: [], actions: [{ type: 0, userid: 'mp-owner' }, { type: 0, userid: 'mp-bob' }],
        });
        expect(await latePresence.json()).toEqual({ error: 0 });
      }
      respondToProbe.resolve();
      const [ownerExit, bobExit, presence] = await departures;
      expect([ownerExit!.status, bobExit!.status, presence!.status]).toEqual([200, 200, 200]);
      expect(await presence!.json()).toEqual({ error: 0 });
      expect(await listActiveCloudDocLiveSockets(dbA, docId)).toEqual([]);

      if (joining) {
        expect(roomClosures).toBe(0);
        expect(await getCloudDocEditorSessionById(dbA, docId, joining.claims.sessionKey, joining.claims.sessionId))
          .toMatchObject({ status: 'room_active', closed_seq: null });
        const last = await podScope.run('B', () => releaseEditor(b, joining));
        expect(last.status).toBe(200);
        expect(await last.json()).toMatchObject({ roomClosed: true });
      }
      await vi.waitFor(async () => {
        expect(await adminDb.query('SELECT session_id FROM cloud_doc_editor_sessions WHERE doc_id = $1', [docId])).toEqual([]);
      });
      expect(roomClosures).toBe(1);
      expect((await writeContent(a, docId)).status).toBe(200);
    } finally {
      respondToProbe.resolve();
      await departures?.catch(() => {});
      bobWs.terminate();
      await podB.close();
      await hubB.stop();
    }
  });

  it('admits just one writer across pods while a dirty native save is in flight', async () => {
    const docId = 'cdoc_mp_concurrent_native_write';
    const original = await buildCloudDocBytesFromContent('.docx', 'Original content');
    const storageKey = buildCloudDocStorageKey('mp-owner', docId, 1);
    const written = await storage.write(storageKey, original);
    await insertCloudDoc(adminDb, {
      id: docId, userId: 'mp-owner', folderId: null, name: 'Concurrent.docx', ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      storageKey, sizeBytes: written.sizeBytes, contentSha256: written.sha256,
    });
    await setCloudDocWopiDbLocksReady(adminDb, true);
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const b = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const editor = await admitEditor(b, docId);
    expect((await b.request(editor.filePath)).status).toBe(200);
    editedDocx = await buildCloudDocBytesFromContent('.docx', 'Native human edits');

    const forceStarted = Promise.withResolvers<string>();
    const replyToForce = Promise.withResolvers<void>();
    const commands: string[] = [];
    cmdServiceHandler = async (_url, init) => {
      const { c, userdata } = JSON.parse(String(init?.body));
      commands.push(c);
      if (c === 'info') return Response.json({ error: 0, users: ['mp-owner'] });
      forceStarted.resolve(userdata);
      await replyToForce.promise;
      return Response.json({ error: 0 });
    };
    const writer = podScope.run('A', () => writeContent(a, docId, { content: 'AI appendix', mode: 'append' }));
    try {
      const userdata = await Promise.race([
        forceStarted.promise,
        writer.then((response) => { throw new Error(`Writer returned ${response.status} before forcesave`); }),
      ]);
      const held = (await getCloudDocById(dbB, docId))!;
      const [, token, epoch] = userdata.split(':');
      expect(held.write_lease_token).toBe(token);
      expect(Number(held.write_lease_epoch)).toBe(Number(epoch));
      expect(Number(held.save_seq)).toBe(0);

      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(original)]), 'Concurrent.docx');
      const losing = await Promise.all([
        podScope.run('B', () => b.request(`/api/cloud-docs/${docId}/file`, {
          method: 'PUT', headers: bearer('mp-owner'), body: form,
        })),
        podScope.run('B', () => b.request(`/api/cloud-docs/${docId}/ops`, {
          method: 'POST', headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
          body: JSON.stringify({ idempotencyKey: 'concurrent-officecli', ops: [
            { command: 'add', parent: '/body', type: 'paragraph', props: { text: 'Losing edit' } },
          ] }),
        })),
        podScope.run('B', () => b.request(`/api/cloud-docs/${docId}/docbuilder`, {
          method: 'POST', headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
          body: JSON.stringify({ script: 'builder.OpenFile(Argument.inputUrl);' }),
        })),
      ]);
      for (const result of losing) {
        expect(result.status).toBe(409);
        expect(await result.json()).toEqual({ error: CLOUD_DOC_ERROR_CODES.WRITE_IN_PROGRESS });
      }
      expect(await getCloudDocById(dbB, docId)).toMatchObject({
        write_lease_token: held.write_lease_token, write_lease_epoch: held.write_lease_epoch,
        storage_key: storageKey, save_seq: held.save_seq,
      });
      const flushed = await postEditorCallback(b, editor, {
        status: 6, userdata, url: 'https://app.im.codes/onlyoffice/cache/files/native-flush.docx',
      });
      expect(flushed.status).toBe(200);
      expect(await flushed.json()).toEqual({ error: 0 });
      replyToForce.resolve();
      expect((await writer).status).toBe(200);
      expect(commands).toEqual(['info', 'forcesave']);

      const committed = (await getCloudDocById(dbB, docId))!;
      expect(committed.write_lease_token).toBeNull();
      expect(Number(committed.save_seq)).toBe(1);
      expect(Number(committed.doc_version)).toBe(2);
      const { content } = await extractCloudDocContent('.docx', await storage.read(committed.storage_key));
      expect(content).toContain('Native human edits');
      expect(content).toContain('AI appendix');
      expect(content).not.toContain('Losing edit');
      cmdServiceHandler = async () => Response.json({ error: 1 });
      expect((await writeContent(b, docId, { content: 'Follow-up', mode: 'append' })).status).toBe(200);
    } finally {
      replyToForce.resolve();
      await writer.catch(() => {});
    }
  });

  it('rejects stale forcesave epochs and commits exactly one duplicate callback across pods', async () => {
    const docId = 'cdoc_mp_concurrent_flush_epochs';
    await seedMarkdown(docId);
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const b = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const editor = await admitEditor(a, docId);
    expect((await a.request(editor.filePath)).status).toBe(200);
    const oldForce = Promise.withResolvers<string>();
    const newForce = Promise.withResolvers<string>();
    const finishOld = Promise.withResolvers<void>();
    const finishNew = Promise.withResolvers<void>();
    const oldCallbackStaged = Promise.withResolvers<void>();
    const allowOldCallbackCommit = Promise.withResolvers<void>();
    const bothCallbacksStaged = Promise.withResolvers<void>();
    const allowCallbackCommit = Promise.withResolvers<void>();
    const url = 'https://app.im.codes/onlyoffice/cache/files/native-flush.md';
    let forceCount = 0;
    cmdServiceHandler = async (_url, init) => {
      const { c, userdata } = JSON.parse(String(init?.body));
      if (c === 'info') return Response.json({ error: 0, users: ['mp-owner'] });
      if (++forceCount === 1) {
        oldForce.resolve(userdata);
        await finishOld.promise;
      } else {
        newForce.resolve(userdata);
        await finishNew.promise;
      }
      return Response.json({ error: 0 });
    };
    const oldWriter = podScope.run('A', () => writeContent(a, docId, { content: 'Old writer', mode: 'append' }));
    const requests: Promise<unknown>[] = [oldWriter];
    let stagedWrite: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const prior = await Promise.race([
        oldForce.promise, oldWriter.then(() => { throw new Error('Old writer never reached forcesave'); }),
      ]);
      const [prefix, priorToken, priorEpoch, seq] = prior.split(':');
      editedMarkdown = '# Stale bytes';
      const write = storage.write.bind(storage);
      stagedWrite = vi.spyOn(storage, 'write').mockImplementationOnce(async (key, bytes) => {
        const result = await write(key, bytes);
        oldCallbackStaged.resolve();
        await allowOldCallbackCommit.promise;
        return result;
      });
      const oldCallback = postEditorCallback(b, editor, { status: 6, url, userdata: prior });
      requests.push(oldCallback);
      await Promise.race([
        oldCallbackStaged.promise,
        oldCallback.then(() => { throw new Error('Old callback did not stage its snapshot before expiry'); }),
      ]);
      // Expire this specific lease directly so the test does not depend on wall-clock sleep.
      const expired = await adminDb.query('UPDATE cloud_docs SET write_lease_expires_at = 0 WHERE id = $1 AND write_lease_token = $2 RETURNING id', [docId, priorToken]);
      expect(expired).toEqual([{ id: docId }]);

      const newWriter = podScope.run('B', () => writeContent(b, docId, { content: 'New AI writer', mode: 'append' }));
      requests.push(newWriter);
      const current = await Promise.race([
        newForce.promise, newWriter.then(() => { throw new Error('New writer never reached forcesave'); }),
      ]);
      const [, currentToken, currentEpoch] = current.split(':');
      expect(currentToken).not.toBe(priorToken);
      expect(Number(currentEpoch)).toBe(Number(priorEpoch) + 1);
      allowOldCallbackCommit.resolve();
      const stale = await Promise.all([
        oldCallback,
        postEditorCallback(a, editor, { status: 6, url, userdata: prior }),
        postEditorCallback(b, editor, { status: 6, url, userdata: [prefix, currentToken, priorEpoch, seq].join(':') }),
        postEditorCallback(a, editor, { status: 6, url, userdata: [prefix, priorToken, currentEpoch, seq].join(':') }),
      ]);
      for (const response of stale) {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ message: 'stale_external_forcesave' });
      }
      finishOld.resolve();
      expect((await oldWriter).status).toBe(409);
      const held = (await getCloudDocById(dbA, docId))!;
      expect(held.write_lease_token).toBe(currentToken);
      expect(Number(held.save_seq)).toBe(0);
      expect((await storage.read(held.storage_key)).toString()).toBe('# Initial content');

      editedMarkdown = '# Latest native save';
      let writes = 0;
      stagedWrite.mockImplementation(async (key: string, bytes: Buffer) => {
        const result = await write(key, bytes);
        if (++writes === 2) bothCallbacksStaged.resolve();
        await allowCallbackCommit.promise;
        return result;
      });
      const duplicates = Promise.all([
        postEditorCallback(a, editor, { status: 6, url, userdata: current }),
        postEditorCallback(b, editor, { status: 6, url, userdata: current }),
      ]);
      requests.push(duplicates);
      await Promise.race([
        bothCallbacksStaged.promise,
        duplicates.then(() => { throw new Error('Duplicate callbacks did not concurrently stage two snapshots'); }),
      ]);
      allowCallbackCommit.resolve();
      const callbacks = await duplicates;
      expect(callbacks.map((response) => response.status).sort()).toEqual([200, 409]);
      const flushed = (await getCloudDocById(dbB, docId))!;
      expect(flushed.write_lease_token).toBe(currentToken);
      expect(Number(flushed.save_seq)).toBe(1);
      expect((await storage.read(flushed.storage_key)).toString()).toBe('# Latest native save');

      // The cross-pod release can retire the editor while the writer holds
      // its lease. The writer must stamp closure for the now-unoccupied key.
      const earlyExit = podScope.run('A', () => releaseEditor(a, editor));
      const exits = Promise.all([earlyExit, podScope.run('B', () => releaseEditor(b, editor))]);
      requests.push(exits);
      const early = await earlyExit;
      expect(early.status).toBe(200);
      expect(await early.json()).toMatchObject({ roomClosed: false });
      expect(await getCloudDocEditorSessionById(dbB, docId, editor.claims.sessionKey, editor.claims.sessionId))
        .toMatchObject({ status: 'closed', closed_seq: null });

      finishNew.resolve();
      const [committed, exitResults] = await Promise.all([newWriter, exits]);
      expect(committed.status).toBe(200);
      expect(exitResults.map((response) => response.status)).toEqual([200, 200]);
      const closed = await getCloudDocEditorSessionById(dbB, docId, editor.claims.sessionKey, editor.claims.sessionId);
      expect(closed?.status).toBe('closed');
      expect(Number(closed?.closed_seq)).toBeGreaterThan(0);
      const final = (await getCloudDocById(dbA, docId))!;
      expect(Number(final.doc_version)).toBe(2);
      expect(Number(final.save_seq)).toBe(1);
      expect(final.write_lease_token).toBeNull();
      expect((await storage.read(final.storage_key)).toString()).toBe('# Latest native save\nNew AI writer');
    } finally {
      allowOldCallbackCommit.resolve();
      allowCallbackCommit.resolve();
      finishOld.resolve();
      finishNew.resolve();
      await Promise.allSettled(requests);
      stagedWrite?.mockRestore();
    }
  });

  it('releases only the departing editor and the matching socket across pods, then immediately permits Markdown writes', async () => {
    const docId = 'cdoc_mp_editor_release';
    await seedMarkdown(docId);
    await upsertCloudDocShare(adminDb, {
      targetKind: 'doc', targetId: docId, shareMode: 'user', targetUserId: 'mp-bob',
      role: 'editor', allowDownload: true, createdBy: 'mp-owner',
    });
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const b = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const owner = await admitEditor(a, docId);
    const bob = await admitEditor(b, docId, 'mp-bob');
    expect(owner.claims.roomId).toBe(bob.claims.roomId);
    expect(owner.claims.sessionId).not.toBe(bob.claims.sessionId);
    const ownerAdmission = await getCloudDocEditorSessionById(dbB, docId, owner.claims.sessionKey, owner.claims.sessionId);
    expect(ownerAdmission?.status).toBe('admitted');
    expect(Number(ownerAdmission?.expires_at) - Number(ownerAdmission?.last_seen_at)).toBe(60_000);

    for (const editor of [owner, bob]) {
      const app = editor === owner ? a : b;
      expect((await app.request(editor.filePath)).status).toBe(200);
      const now = Date.now();
      await upsertCloudDocLiveSocket(adminDb, {
        docId, podId: editor.claims.userId, connId: 'room-socket', userId: editor.claims.userId,
        role: 'editor', engine: 'onlyoffice', mode: 'edit', editorSessionKey: editor.claims.sessionKey,
        editorSessionId: editor.claims.sessionId, editorRoomId: editor.claims.roomId, expiresAt: now + 600_000, lastSeenAt: now,
      });
    }
    const release = (token: string, userId: string, target = docId) => b.request(`/api/cloud-docs/${target}/editor-session/release`, {
      method: 'POST', headers: { ...bearer(userId), 'Content-Type': 'application/json' },
      body: JSON.stringify({ editorSessionToken: token }),
    });
    expect((await release(owner.token, 'mp-bob')).status).toBe(403);
    expect((await release(owner.token, 'mp-owner', 'cdoc_other')).status).toBe(403);
    expect((await release('invalid', 'mp-owner')).status).toBe(403);

    cmdServiceHandler = async (_url, init) => {
      const { c } = JSON.parse(String(init?.body));
      return Response.json(c === 'info' ? { error: 0, users: ['mp-bob'] } : { error: 6 });
    };
    expect(await (await release(owner.token, 'mp-owner')).json()).toMatchObject({ ok: true, roomClosed: false });
    expect(await getCloudDocEditorSessionById(dbB, docId, owner.claims.sessionKey, owner.claims.sessionId))
      .toMatchObject({ status: 'closed', closed_seq: null });
    expect(await getCloudDocEditorSessionById(dbA, docId, bob.claims.sessionKey, bob.claims.sessionId))
      .toMatchObject({ status: 'room_active', room_id: bob.claims.roomId });
    expect((await listActiveCloudDocLiveSockets(dbB, docId)).map((socket) => socket.user_id)).toEqual(['mp-bob']);
    const ownerWithoutSocket = await admitEditor(a, docId);
    expect((await a.request(ownerWithoutSocket.filePath)).status).toBe(200);
    const presence = { status: 1, key: bob.claims.sessionKey, users: ['mp-bob'], actions: [{ type: 0, userid: 'mp-owner' }] };
    expect((await a.request(bob.callbackPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: signJwt(presence, OO_SECRET, 300) }),
    })).status).toBe(200);
    expect(await getCloudDocEditorSessionById(dbB, docId, ownerWithoutSocket.claims.sessionKey, ownerWithoutSocket.claims.sessionId))
      .toMatchObject({ status: 'closed', closed_seq: null });
    expect(await getCloudDocEditorSessionById(dbA, docId, bob.claims.sessionKey, bob.claims.sessionId))
      .toMatchObject({ status: 'room_active', room_id: bob.claims.roomId });
    expect((await writeContent(b, docId)).status).toBe(409);

    cmdServiceHandler = async () => Response.json({ error: 0, users: [] });
    expect(await (await release(bob.token, 'mp-bob')).json()).toMatchObject({ ok: true, roomClosed: true });
    expect((await writeContent(a, docId)).status).toBe(200);
    const reopened = await admitEditor(a, docId);
    expect((await release(bob.token, 'mp-bob')).status).toBe(200);
    expect(await getCloudDocEditorSessionById(dbB, docId, reopened.claims.sessionKey, reopened.claims.sessionId))
      .toMatchObject({ status: 'admitted' });
  });

  it('lets unused admission and clean native rooms coexist with writes, then closes only the superseded key', async () => {
    const docId = 'cdoc_mp_editor_stale';
    await seedMarkdown(docId);
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const b = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const first = await admitEditor(a, docId);
    const commands: Array<{ c: string; key: string; users?: string[] }> = [];
    cmdServiceHandler = async (_url, init) => {
      commands.push(JSON.parse(String(init?.body)));
      return Response.json({ error: 1 });
    };
    expect((await writeContent(b, docId)).status).toBe(200);
    expect(commands).toEqual([expect.objectContaining({ c: 'info', key: first.claims.sessionKey })]);
    expect(await getCloudDocEditorSessionById(dbB, docId, first.claims.sessionKey, first.claims.sessionId))
      .toMatchObject({ status: 'closed' });

    const active = await admitEditor(a, docId);
    expect((await a.request(active.filePath)).status).toBe(200);
    cmdServiceHandler = async (_url, init) => {
      const command = JSON.parse(String(init?.body));
      commands.push(command);
      if (command.c === 'info') return Response.json({ error: 0, users: ['mp-owner'] });
      return Response.json({ error: command.c === 'forcesave' ? 4 : 0 });
    };
    expect((await writeContent(b, docId)).status).toBe(200);
    expect(commands.slice(1)).toEqual([
      expect.objectContaining({ c: 'info', key: active.claims.sessionKey }),
      expect.objectContaining({ c: 'forcesave', key: active.claims.sessionKey }),
      expect.objectContaining({ c: 'drop', key: active.claims.sessionKey, users: ['mp-owner'] }),
    ]);
    expect(await getCloudDocEditorSessionById(dbB, docId, active.claims.sessionKey, active.claims.sessionId))
      .toMatchObject({ status: 'closed' });
    expect((await b.request(active.filePath)).status).toBe(409);
    const next = await admitEditor(a, docId);
    expect(next.claims.sessionKey).not.toBe(active.claims.sessionKey);
  });

  it.each([false, true])('flushes dirty markdown across pods before writing (expectedVersion=%s)', async (useExpectedVersion) => {
    const docId = 'cdoc_mp_native_flush_' + useExpectedVersion;
    await seedMarkdown(docId);
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const b = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const editor = await admitEditor(a, docId);
    expect((await a.request(editor.filePath)).status).toBe(200);
    editedMarkdown = '# Human edits';
    const savedFileUrl = 'https://app.im.codes/onlyoffice/cache/files/native-flush.md';
    const commands: string[] = [];
    let callbackResult: Response | undefined;
    cmdServiceHandler = async (_url, init) => {
      const { c, userdata } = JSON.parse(String(init?.body));
      commands.push(c);
      if (c === 'info') return Response.json({ error: 0, users: ['mp-owner'] });
      if (c === 'drop') return Response.json({ error: 0 });
      expect((await getCloudDocById(dbA, docId))?.write_lease_token).toEqual(expect.any(String));
      callbackResult = await a.request(editor.callbackPath, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: signJwt({ status: 6, key: editor.claims.sessionKey, url: savedFileUrl, userdata }, OO_SECRET, 300) }),
      });
      return Response.json({ error: 0 });
    };

    const result = await writeContent(b, docId, {
      content: 'AI appendix', mode: 'append', ...(useExpectedVersion ? { expectedVersion: 1 } : {}),
    });
    expect(callbackResult?.status).toBe(200);
    expect(commands).toEqual(['info', 'forcesave']);
    const row = (await getCloudDocById(dbB, docId))!;
    expect(row.write_lease_token).toBeNull();
    expect(Number(row.save_seq)).toBe(1);
    const content = (await storage.read(row.storage_key)).toString();
    if (useExpectedVersion) {
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ error: 'version_conflict', currentVersion: 1, saveSeq: 1 });
      expect(content).toBe('# Human edits');
      expect(Number(row.doc_version)).toBe(1);
    } else {
      expect(result.status).toBe(200);
      expect(content).toBe('# Human edits\nAI appendix');
      expect(Number(row.doc_version)).toBe(2);
    }
  });

  it('bounds a missing native callback and releases the writer lease for retry', async () => {
    const docId = 'cdoc_mp_missing_native_flush';
    await seedMarkdown(docId);
    const app = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    cmdServiceHandler = async (_url, init) => Response.json(
      JSON.parse(String(init?.body)).c === 'info' ? { error: 0, users: ['mp-owner'] } : { error: 0 },
    );
    const startedAt = Date.now();
    const response = await writeContent(app, docId);
    expect(response.status).toBe(409);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect((await getCloudDocById(dbB, docId))?.write_lease_token).toBeNull();
    cmdServiceHandler = async () => Response.json({ error: 1 });
    expect((await writeContent(app, docId)).status).toBe(200);
  });

  it('renews an active edit lease with PING and releases an explicitly unsubscribed session across pods', async () => {
    const docId = 'cdoc_mp_editor_ws_release';
    await seedMarkdown(docId);
    const hub = new GlobalTaskHub();
    const pod = await attachPodHttpAndWs(dbA, makeEnv(dbA), storage, hub);
    const writer = buildApp(makeEnv(dbB), { cloudDocStorage: storage, globalTaskHub: new GlobalTaskHub() });
    const sockets: WebSocket[] = [];
    const connect = async () => {
      const ticket = signJwt({ sub: 'mp-owner' }, JWT_KEY, 60);
      const ws = new WebSocket(`${pod.wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(ticket)}`);
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      return ws;
    };
    try {
      const editor = await admitEditor(pod.app, docId);
      expect((await pod.app.request(editor.filePath)).status).toBe(200);
      const socket = await connect();
      const viewer = await connect();
      socket.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId, engine: 'onlyoffice', mode: 'edit',
        editorSessionKey: editor.claims.sessionKey, editorSessionToken: editor.token, editorGeneration: 1,
      }));
      viewer.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId, mode: 'view' }));
      await vi.waitFor(async () => expect(await listActiveCloudDocLiveSockets(dbB, docId)).toHaveLength(2));
      viewer.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE, docId }));
      viewer.close();
      await vi.waitFor(async () => expect(await listActiveCloudDocLiveSockets(dbB, docId)).toHaveLength(1));
      const editRow = () => getCloudDocEditorSessionById(dbB, docId, editor.claims.sessionKey, editor.claims.sessionId);
      const before = Number((await editRow())?.last_seen_at);
      socket.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.PING }));
      await vi.waitFor(async () => expect(Number((await editRow())?.last_seen_at)).toBeGreaterThan(before));

      cmdServiceHandler = async () => new Response(null, { status: 503 });
      expect((await writeContent(writer, docId)).status).toBe(409);
      const orphan = await admitEditor(pod.app, docId);
      expect((await pod.app.request(orphan.filePath)).status).toBe(200);
      const losingSocket = await connect();
      const subscribe = (ws: WebSocket, token: string) => ws.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId, engine: 'onlyoffice', mode: 'edit',
        editorSessionKey: editor.claims.sessionKey, editorSessionToken: token, editorGeneration: 1,
      }));
      subscribe(losingSocket, orphan.token);
      await vi.waitFor(async () => expect(await listActiveCloudDocLiveSockets(dbB, docId)).toHaveLength(2));
      socket.terminate();
      losingSocket.terminate();
      await vi.waitFor(async () => expect(await listActiveCloudDocLiveSockets(dbB, docId)).toHaveLength(0));
      const reconnected = await connect();
      subscribe(reconnected, editor.token);
      await vi.waitFor(async () => expect(await listActiveCloudDocLiveSockets(dbB, docId)).toHaveLength(1));
      cmdServiceHandler = async () => Response.json({ error: 1 });
      await vi.waitFor(async () => {
        expect(await getCloudDocEditorSessionById(dbB, docId, orphan.claims.sessionKey, orphan.claims.sessionId))
          .toMatchObject({ status: 'closed' });
      }, { timeout: CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS + 2_000, interval: 100 });
      expect((await editRow())?.status).toBe('room_active');
      reconnected.send(JSON.stringify({
        type: GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE, docId, releaseSession: true, editorSessionToken: editor.token,
      }));
      await vi.waitFor(async () => expect(await listActiveCloudDocLiveSockets(dbB, docId)).toHaveLength(0));
      expect((await writeContent(writer, docId)).status).toBe(200);
    } finally {
      for (const socket of sockets) socket.terminate();
      await pod.close();
      await hub.stop();
    }
  });

  it.each(['clean', 'saving', 'abandoned'] as const)('releases WOPI write protection for a %s editor', async (leaving) => {
    const docId = 'cdoc_mp_collabora_' + leaving;
    await seedMarkdown(docId);
    const env = makeEnv(dbA, {
      OFFICE_ENGINE: 'collabora', ONLYOFFICE_ENABLED: 'false', COLLABORA_ENABLED: 'true',
    });
    const app = buildApp(env, { cloudDocStorage: storage });
    const fileId = buildWopiCloudDocFileId(docId);
    const sessionId = 'wopi-' + leaving;
    const credential = issueWopiAccessCredential({
      sourceKind: 'cloud_doc', fileId, actorId: 'mp-owner', actorName: 'Owner',
      canWrite: true, allowDownload: true, cloudDocId: docId, userId: 'mp-owner',
      baseDocVersion: 1, sessionKey: fileId, sessionId,
    }, env);
    const wopi = (override: string, suffix = '', body?: string) => app.request(`/api/wopi/files/${fileId}${suffix}`, {
      method: 'POST', body, headers: {
        Authorization: `Bearer ${credential.accessToken}`, 'X-WOPI-Override': override, 'X-WOPI-Lock': 'test-wopi',
      },
    });
    expect((await wopi('LOCK')).status).toBe(200);
    const session = (await getCloudDocEditorSessionById(dbB, docId, fileId, sessionId))!;
    expect(Number(session.expires_at) - Number(session.last_seen_at)).toBe(OFFICE_ENGINE_DEFAULTS.WOPI_LOCK_TTL_MS);

    if (leaving === 'abandoned') {
      await adminDb.execute('UPDATE cloud_doc_wopi_locks SET updated_at = $2 WHERE file_id = $1', [
        fileId, Date.now() - CLOUD_DOC_EDITOR_RECONNECT_GRACE_MS - 1,
      ]);
    } else {
      const editorSessionToken = signCloudDocEditorSessionToken({
        docId, userId: 'mp-owner', sessionKey: fileId, sessionId, roomId: session.room_id!,
      }, JWT_KEY);
      const release = await app.request(`/api/cloud-docs/${docId}/editor-session/release`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ editorSessionToken, collaboraSaving: leaving === 'saving' }),
      });
      expect(await release.json()).toMatchObject({ ok: true, roomClosed: leaving === 'clean' });
      if (leaving === 'saving') {
        expect(await getCloudDocEditorSessionById(dbB, docId, fileId, sessionId))
          .toMatchObject({ status: 'closed', closed_seq: null });
        expect((await writeContent(app, docId)).status).toBe(409);
        expect((await wopi('PUT', '/contents', '# Saved by Collabora')).status).toBe(200);
        expect((await wopi('UNLOCK')).status).toBe(200);
      }
    }
    expect((await writeContent(app, docId)).status).toBe(200);
    expect(await listActiveWopiLocksForDoc(dbB, docId, Date.now())).toHaveLength(0);
    const released = await getCloudDocEditorSessionById(dbB, docId, fileId, sessionId);
    if (leaving === 'abandoned') {
      expect(released?.status).toBe('closed');
    } else {
      // A proven room with no pending live operation is removed by reconciliation.
      expect(released).toBeNull();
    }
  });

  it('recovers a stale OnlyOffice session before an idempotent POST /ops writes', async () => {
    const docId = 'cdoc_mp_editor_stale_ops';
    const storageKey = buildCloudDocStorageKey('mp-owner', docId, 1);
    const initialBytes = await buildBlankDocumentBytes('.docx');
    const written = await storage.write(storageKey, initialBytes);
    await insertCloudDoc(adminDb, {
      id: docId, userId: 'mp-owner', folderId: null, name: 'Ops.docx', ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      storageKey, sizeBytes: written.sizeBytes, contentSha256: written.sha256,
    });
    await setCloudDocWopiDbLocksReady(adminDb, true);
    const a = buildApp(makeEnv(dbA), { cloudDocStorage: storage });
    const b = buildApp(makeEnv(dbB), { cloudDocStorage: storage });
    const editor = await admitEditor(a, docId);
    expect((await a.request(editor.filePath)).status).toBe(200);

    installMockOfficeCli();
    cmdServiceHandler = async () => Response.json({ error: 1 });

    const response = await b.request(`/api/cloud-docs/${docId}/ops`, {
      method: 'POST', headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: 'stale-room-write-1', ops: [
        { command: 'add', parent: '/body', type: 'paragraph', props: { text: 'new paragraph' } },
      ] }),
    });
    expect(response.status).toBe(200);
  });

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

    // An active room whose native forcesave fails must fence the write.
    cmdServiceHandler = async (_url, init) => Response.json(
      JSON.parse(String(init?.body)).c === 'info' ? { error: 0, users: ['mp-owner'] } : { error: 6 },
    );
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

    // A previous human save does not waive a subsequent failed native flush.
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

    cmdServiceHandler = async () => Response.json({ error: 1 });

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

      // 4. Revoke Bob's share BEFORE a second real PG LISTEN disconnect -> reconnect MUST emit CLOUD_DOC_ACCESS_CHANGED (keeping WS open) with zero extra DOC_RESYNC!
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

      await vi.waitFor(() => {
        expect(bobFrames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === docId
          && f.allowed === false
          && f.reason === 'share_revoked',
        )).toBe(true);
      }, { timeout: 10_000 });
      expect(bobWs.readyState).toBe(WebSocket.OPEN);
      expect(bobFrames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_RESYNC).length).toBe(resyncBeforeRevoke);
      bobWs.close();
      await bobClosePromise;
    } finally {
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  }, 30_000);

  it('CE-3 two-PG-connection lock fence: share downgrade/revoke waits for subscribe FOR SHARE across direct doc & nested ancestor folders (and never commits edit after ACL commit)', async () => {
    const url = process.env.TEST_DATABASE_URL!;
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const bytes = await buildBlankDocumentBytes('.docx');

    // Create sibling doc_b (stays editor), direct-shared doc_direct, reverse-case doc_reverse,
    // and nested folder hierarchy rootFolder -> childFolder -> doc_nested (rootFolder shared as editor).
    const rootFolder = await createCloudDocFolder(adminDb, { userId: 'mp-owner', name: `Root_${suffix}` });
    const childFolder = await createCloudDocFolder(adminDb, { userId: 'mp-owner', name: `Child_${suffix}`, parentId: rootFolder.id });

    const docSibling = `cdoc_sib_${suffix}`;
    const docDirect = `cdoc_dir_${suffix}`;
    const docReverse = `cdoc_rev_${suffix}`;
    const docNested = `cdoc_nst_${suffix}`;

    for (const [id, folderId, name] of [
      [docSibling, null, 'Sibling.docx'],
      [docDirect, null, 'Direct.docx'],
      [docReverse, null, 'Reverse.docx'],
      [docNested, childFolder.id, 'Nested.docx'],
    ] as const) {
      const storageKey = buildCloudDocStorageKey('mp-owner', id, 1);
      const written = await storage.write(storageKey, bytes);
      await insertCloudDoc(adminDb, {
        id,
        userId: 'mp-owner',
        folderId,
        name,
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: written.sizeBytes,
        contentSha256: written.sha256,
        storageKey,
      });
    }

    await upsertCloudDocShare(adminDb, {
      targetKind: 'doc',
      targetId: docSibling,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'editor',
      allowDownload: true,
      createdBy: 'mp-owner',
    });
    await upsertCloudDocShare(adminDb, {
      targetKind: 'doc',
      targetId: docDirect,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'editor',
      allowDownload: true,
      createdBy: 'mp-owner',
    });
    await upsertCloudDocShare(adminDb, {
      targetKind: 'doc',
      targetId: docReverse,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'editor',
      allowDownload: true,
      createdBy: 'mp-owner',
    });
    const rootFolderShare = await upsertCloudDocShare(adminDb, {
      targetKind: 'folder',
      targetId: rootFolder.id,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'editor',
      allowDownload: true,
      createdBy: 'mp-owner',
    });

    // Build two distinct PG-backed Database handles with optional pre/post-COMMIT hooks on real PoolClients.
    let subPreCommitHook: ((docId: string) => Promise<void>) | null = null;
    let onSubTxCommitted: ((docId: string) => void) | null = null;
    let writePreCommitHook: (() => Promise<void>) | null = null;
    let onWriteTxCommitted: (() => void) | null = null;

    const gatedDbA: Database = {
      hasPool: dbA.hasPool.bind(dbA),
      isDedicatedConnection: dbA.isDedicatedConnection.bind(dbA),
      query: dbA.query.bind(dbA),
      queryOne: dbA.queryOne.bind(dbA),
      execute: dbA.execute.bind(dbA),
      exec: dbA.exec.bind(dbA),
      withConnection: dbA.withConnection.bind(dbA),
      close: dbA.close.bind(dbA),
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        let touchedDocId: string | null = null;
        const result = await dbA.transaction(async (realTx) => {
          const wrappedTx: Database = {
            hasPool: realTx.hasPool.bind(realTx),
            isDedicatedConnection: realTx.isDedicatedConnection.bind(realTx),
            query: realTx.query.bind(realTx),
            queryOne: realTx.queryOne.bind(realTx),
            exec: realTx.exec.bind(realTx),
            withConnection: realTx.withConnection.bind(realTx),
            close: realTx.close.bind(realTx),
            async execute(sql: string, params: unknown[] = []) {
              if (sql.includes('INSERT INTO cloud_doc_live_sockets') && typeof params[0] === 'string') {
                touchedDocId = params[0];
              }
              return realTx.execute(sql, params);
            },
            async transaction<R>(nestedFn: (ntx: Database) => Promise<R>): Promise<R> {
              return nestedFn(wrappedTx);
            },
          } as unknown as Database;
          const inner = await fn(wrappedTx);
          if (touchedDocId && subPreCommitHook) {
            await subPreCommitHook(touchedDocId);
          }
          return inner;
        });
        if (touchedDocId && onSubTxCommitted) {
          onSubTxCommitted(touchedDocId);
        }
        return result;
      },
    } as unknown as Database;

    const gatedDbB: Database = {
      hasPool: dbB.hasPool.bind(dbB),
      isDedicatedConnection: dbB.isDedicatedConnection.bind(dbB),
      query: dbB.query.bind(dbB),
      queryOne: dbB.queryOne.bind(dbB),
      execute: dbB.execute.bind(dbB),
      exec: dbB.exec.bind(dbB),
      withConnection: dbB.withConnection.bind(dbB),
      close: dbB.close.bind(dbB),
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        let touchedShares = false;
        const result = await dbB.transaction(async (realTx) => {
          const wrappedTx: Database = {
            hasPool: realTx.hasPool.bind(realTx),
            isDedicatedConnection: realTx.isDedicatedConnection.bind(realTx),
            query: realTx.query.bind(realTx),
            queryOne: realTx.queryOne.bind(realTx),
            exec: realTx.exec.bind(realTx),
            withConnection: realTx.withConnection.bind(realTx),
            close: realTx.close.bind(realTx),
            async execute(sql: string, params: unknown[] = []) {
              if (sql.includes('cloud_doc_shares')) {
                touchedShares = true;
              }
              return realTx.execute(sql, params);
            },
            async transaction<R>(nestedFn: (ntx: Database) => Promise<R>): Promise<R> {
              return nestedFn(wrappedTx);
            },
          } as unknown as Database;
          const inner = await fn(wrappedTx);
          if (touchedShares && writePreCommitHook) {
            await writePreCommitHook();
          }
          return inner;
        });
        if (touchedShares && onWriteTxCommitted) {
          onWriteTxCommitted();
        }
        return result;
      },
    } as unknown as Database;

    const hubA = new GlobalTaskHub();
    const hubB = new GlobalTaskHub();
    await hubA.start(url, gatedDbA);
    await hubB.start(url, gatedDbB);
    const podA = await attachPodHttpAndWs(gatedDbA, makeEnv(gatedDbA), storage, hubA);
    const podB = await attachPodHttpAndWs(gatedDbB, makeEnv(gatedDbB), storage, hubB);

    // Delay cross-pod notifications from Pod B -> Pod A until test releases them explicitly.
    let notifyGate: Promise<void> | null = null;
    const origHubBNotify = hubB.notifyCloudDocAccessChanged.bind(hubB);
    hubB.notifyCloudDocAccessChanged = async (dbArg, docIds) => {
      if (notifyGate) {
        await notifyGate;
      }
      return origHubBNotify(dbArg, docIds);
    };

    const releaseOnTeardown: Array<() => void> = [];
    let bobWsRef: WebSocket | null = null;
    try {
      const gtRes = await fetch(`${podA.baseUrl}${GLOBAL_TASK_TICKET_PATH}`, {
        method: 'POST',
        headers: bearer('mp-bob'),
      });
      const { ticket: gtTicket } = (await gtRes.json()) as { ticket: string };
      const bobFrames: Array<Record<string, unknown>> = [];
      const bobWs = new WebSocket(`${podA.wsBase}${GLOBAL_TASK_WS_PATH}?ticket=${encodeURIComponent(gtTicket)}`, {
        origin: 'https://app.im.codes',
      });
      bobWsRef = bobWs;
      bobWs.on('error', () => {});
      await new Promise<void>((r) => bobWs.once('open', () => r()));
      bobWs.on('message', (d) => {
        try { bobFrames.push(JSON.parse(String(d)) as Record<string, unknown>); } catch { /* ignore */ }
      });

      // Baseline subscribe sibling doc_b
      bobWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: docSibling, mode: 'edit', editorGeneration: 1 }));
      await vi.waitFor(() => {
        expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === docSibling)).toBe(true);
      });

      const events: string[] = [];

      // ── Case 1: Direct doc subscribe holds FOR SHARE after final ACL read & BEFORE COMMIT; Connection 2 downgrade waits on PG lock ──
      let enterBarrier1!: () => void;
      const enteredBarrier1 = new Promise<void>((r) => { enterBarrier1 = r; });
      let releaseSubCommit1!: () => void;
      const subCommitGate1 = new Promise<void>((r) => { releaseSubCommit1 = r; });
      releaseOnTeardown.push(releaseSubCommit1);
      let releaseNotify1!: () => void;
      notifyGate = new Promise<void>((r) => { releaseNotify1 = r; });
      releaseOnTeardown.push(releaseNotify1);

      subPreCommitHook = async (docId) => {
        if (docId === docDirect) {
          events.push('sub1:post_final_acl_pre_commit');
          enterBarrier1();
          await subCommitGate1;
        }
      };
      onSubTxCommitted = (docId) => {
        if (docId === docDirect) {
          events.push('sub1:tx_committed');
        }
      };

      bobWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: docDirect, mode: 'edit', editorGeneration: 1 }));
      await enteredBarrier1;

      // While Connection 1 is paused before COMMIT, live_sockets MUST NOT have committed docDirect yet.
      const preCommitRows1 = await adminDb.query<{ doc_id: string }>(
        'SELECT doc_id FROM cloud_doc_live_sockets WHERE doc_id = $1',
        [docDirect],
      );
      expect(preCommitRows1).toHaveLength(0);

      // Connection 2 concurrently downgrades docDirect -> viewer.
      let write1TxCommitted = false;
      let markWrite1Committed!: () => void;
      const write1TxCommittedPromise = new Promise<void>((r) => { markWrite1Committed = r; });
      onWriteTxCommitted = () => {
        write1TxCommitted = true;
        events.push('write1:committed');
        markWrite1Committed();
      };
      const write1Promise = podB.app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: docDirect,
          shareMode: 'user',
          targetUserId: 'mp-bob',
          role: 'viewer',
          allowDownload: true,
        }),
      });

      // Wait briefly and prove PostgreSQL FOR UPDATE on Connection 2 is blocked by Connection 1's FOR SHARE!
      await new Promise((r) => setTimeout(r, 150));
      expect(write1TxCommitted).toBe(false);
      const midShare1 = await adminDb.queryOne<{ role: string }>(
        `SELECT role FROM cloud_doc_shares WHERE target_kind = 'doc' AND target_id = $1 AND revoked_at IS NULL`,
        [docDirect],
      );
      expect(midShare1?.role).toBe('editor');

      // Release Connection 1 COMMIT -> sub commits BEFORE write1 commits!
      events.push('sub1:releasing_commit');
      releaseSubCommit1();
      await write1TxCommittedPromise;
      await vi.waitFor(() => {
        expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === docDirect)).toBe(true);
      });
      onSubTxCommitted = null;
      onWriteTxCommitted = null;
      subPreCommitHook = null;

      expect(events.indexOf('sub1:tx_committed')).toBeGreaterThan(-1);
      expect(events.indexOf('write1:committed')).toBeGreaterThan(-1);
      expect(events.indexOf('sub1:tx_committed')).toBeLessThan(events.indexOf('write1:committed'));

      // Now release delayed PG notification -> write1 HTTP finishes and docDirect downgrades on Bob's WS.
      releaseNotify1();
      notifyGate = null;
      const write1Res = await write1Promise;
      expect(write1Res.status).toBe(201);
      await vi.waitFor(() => {
        expect(bobFrames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === docDirect
          && f.allowed === true
          && f.role === 'viewer'
          && f.reason === 'role_downgraded',
        )).toBe(true);
      }, { timeout: 10_000 });
      // The access-change frame can arrive before the live socket row is updated.
      await vi.waitFor(async () => {
        const liveDirectAfter1 = await adminDb.queryOne<{ mode: string }>(
          'SELECT mode FROM cloud_doc_live_sockets WHERE doc_id = $1',
          [docDirect],
        );
        expect(liveDirectAfter1?.mode).toBe('view');
      }, { timeout: 5_000 });

      // ── Case 2: Nested ancestor folder share (rootFolder -> childFolder -> docNested) holds FOR SHARE on rootFolder; revoke rootFolder waits on PG lock ──
      let enterBarrier2!: () => void;
      const enteredBarrier2 = new Promise<void>((r) => { enterBarrier2 = r; });
      let releaseSubCommit2!: () => void;
      const subCommitGate2 = new Promise<void>((r) => { releaseSubCommit2 = r; });
      releaseOnTeardown.push(releaseSubCommit2);
      let releaseNotify2!: () => void;
      notifyGate = new Promise<void>((r) => { releaseNotify2 = r; });
      releaseOnTeardown.push(releaseNotify2);
      const events2: string[] = [];

      subPreCommitHook = async (docId) => {
        if (docId === docNested) {
          events2.push('sub2:post_final_acl_pre_commit');
          enterBarrier2();
          await subCommitGate2;
        }
      };
      onSubTxCommitted = (docId) => {
        if (docId === docNested) {
          events2.push('sub2:tx_committed');
        }
      };

      bobWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: docNested, mode: 'edit', editorGeneration: 1 }));
      await enteredBarrier2;

      let write2TxCommitted = false;
      let markWrite2Committed!: () => void;
      const write2TxCommittedPromise = new Promise<void>((r) => { markWrite2Committed = r; });
      onWriteTxCommitted = () => {
        write2TxCommitted = true;
        events2.push('write2:committed');
        markWrite2Committed();
      };
      const write2Promise = podB.app.request(`/api/cloud-docs/shares/${rootFolderShare.id}`, {
        method: 'DELETE',
        headers: bearer('mp-owner'),
      });

      await new Promise((r) => setTimeout(r, 150));
      expect(write2TxCommitted).toBe(false);
      const midFolderShare = await adminDb.queryOne<{ revoked_at: number | null }>(
        'SELECT revoked_at FROM cloud_doc_shares WHERE id = $1',
        [rootFolderShare.id],
      );
      expect(midFolderShare?.revoked_at).toBeNull();

      releaseSubCommit2();
      await write2TxCommittedPromise;
      await vi.waitFor(() => {
        expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === docNested)).toBe(true);
      });
      onSubTxCommitted = null;
      onWriteTxCommitted = null;
      subPreCommitHook = null;

      expect(events2.indexOf('sub2:tx_committed')).toBeGreaterThan(-1);
      expect(events2.indexOf('write2:committed')).toBeGreaterThan(-1);
      expect(events2.indexOf('sub2:tx_committed')).toBeLessThan(events2.indexOf('write2:committed'));

      releaseNotify2();
      notifyGate = null;
      const write2Res = await write2Promise;
      expect(write2Res.status).toBe(200);
      await vi.waitFor(() => {
        expect(bobFrames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === docNested
          && f.allowed === false
          && f.reason === 'share_revoked',
        )).toBe(true);
      }, { timeout: 10_000 });
      await vi.waitFor(async () => {
        const liveNestedRows = await adminDb.query<{ doc_id: string }>(
          'SELECT doc_id FROM cloud_doc_live_sockets WHERE doc_id = $1',
          [docNested],
        );
        expect(liveNestedRows).toHaveLength(0);
      }, { timeout: 5_000 });

      // ── Case 3: Reverse race — share downgrade holds FOR UPDATE before COMMIT while subscribe starts; notify suppressed/delayed -> ZERO edit ever committed or ACKed ──
      let enterWriteBarrier3!: () => void;
      const enteredWriteBarrier3 = new Promise<void>((r) => { enterWriteBarrier3 = r; });
      let releaseWriteCommit3!: () => void;
      const writeCommitGate3 = new Promise<void>((r) => { releaseWriteCommit3 = r; });
      releaseOnTeardown.push(releaseWriteCommit3);
      let releaseNotify3!: () => void;
      notifyGate = new Promise<void>((r) => { releaseNotify3 = r; });
      releaseOnTeardown.push(releaseNotify3);

      let markWrite3Committed!: () => void;
      const write3TxCommittedPromise = new Promise<void>((r) => { markWrite3Committed = r; });
      onWriteTxCommitted = () => {
        markWrite3Committed();
      };
      writePreCommitHook = async () => {
        enterWriteBarrier3();
        await writeCommitGate3;
      };

      const write3Promise = podB.app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: { ...bearer('mp-owner'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: docReverse,
          shareMode: 'user',
          targetUserId: 'mp-bob',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      await enteredWriteBarrier3;

      bobWs.send(JSON.stringify({ type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE, docId: docReverse, mode: 'edit', editorGeneration: 1 }));
      await new Promise((r) => setTimeout(r, 150));
      // Subscribe MUST be blocked waiting on Connection 2's FOR UPDATE lock: no ACK, no access_changed, no live_socket row!
      expect(bobFrames.some((f) => f.docId === docReverse)).toBe(false);
      expect(await adminDb.query('SELECT mode FROM cloud_doc_live_sockets WHERE doc_id = $1', [docReverse])).toHaveLength(0);

      // Commit viewer downgrade while notification stays blocked -> subscribe unblocks, reads committed viewer, NEVER writes edit or ACKs edit!
      releaseWriteCommit3();
      await write3TxCommittedPromise;
      onWriteTxCommitted = null;
      writePreCommitHook = null;

      await vi.waitFor(() => {
        expect(bobFrames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED
          && f.docId === docReverse
          && f.allowed === true
          && f.role === 'viewer'
          && f.reason === 'role_downgraded',
        )).toBe(true);
      }, { timeout: 10_000 });
      expect(bobFrames.some((f) => f.type === GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK && f.docId === docReverse)).toBe(false);
      await vi.waitFor(async () => {
        const liveRevAfter3 = await adminDb.queryOne<{ mode: string }>(
          'SELECT mode FROM cloud_doc_live_sockets WHERE doc_id = $1',
          [docReverse],
        );
        expect(liveRevAfter3?.mode).toBe('view');
      }, { timeout: 5_000 });
      releaseNotify3();
      notifyGate = null;
      const write3Res = await write3Promise;
      expect(write3Res.status).toBe(201);

      // Sibling docSibling on the SAME WS MUST still receive live updates cleanly!
      await hubA.notifyCloudDocUpdated(gatedDbA, {
        docId: docSibling,
        docVersion: 2,
        saveSeq: 3,
        contentSha256: 'sha-sibling-alive',
      });
      await vi.waitFor(() => {
        expect(bobFrames.some((f) =>
          f.type === GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED
          && f.docId === docSibling
          && f.saveSeq === 3,
        )).toBe(true);
      });

      bobWs.close();
    } finally {
      for (const rel of releaseOnTeardown) {
        try { rel(); } catch { /* ignore */ }
      }
      notifyGate = null;
      subPreCommitHook = null;
      onSubTxCommitted = null;
      writePreCommitHook = null;
      onWriteTxCommitted = null;
      try { bobWsRef?.close(); } catch { /* ignore */ }
      await podA.close();
      await podB.close();
      await hubA.stop();
      await hubB.stop();
    }
  }, 30_000);

  it('concurrent deleteCloudDocFolderTree and shared child deleteCloudDocRecord on two PG connections never deadlock (40P01) and clean up shares consistently', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const bytes = await buildBlankDocumentBytes('.docx');

    // Helper: wrap db.transaction to pause inside a real PG PoolClient right after matching execute() + COMMIT fence.
    const withPostShareDeletePause = (
      baseDb: Database,
      shouldPauseSql: (sql: string) => boolean,
      onEntered: () => void,
      gate: Promise<void>,
    ): Database => ({
      hasPool: baseDb.hasPool.bind(baseDb),
      isDedicatedConnection: baseDb.isDedicatedConnection.bind(baseDb),
      query: baseDb.query.bind(baseDb),
      queryOne: baseDb.queryOne.bind(baseDb),
      execute: baseDb.execute.bind(baseDb),
      exec: baseDb.exec.bind(baseDb),
      withConnection: baseDb.withConnection.bind(baseDb),
      close: baseDb.close.bind(baseDb),
      async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
        return baseDb.transaction(async (realTx) => {
          const wrappedTx: Database = {
            hasPool: realTx.hasPool.bind(realTx),
            isDedicatedConnection: realTx.isDedicatedConnection.bind(realTx),
            query: realTx.query.bind(realTx),
            queryOne: realTx.queryOne.bind(realTx),
            exec: realTx.exec.bind(realTx),
            withConnection: realTx.withConnection.bind(realTx),
            close: realTx.close.bind(realTx),
            async execute(sql: string, params: unknown[] = []) {
              const res = await realTx.execute(sql, params);
              if (shouldPauseSql(sql)) {
                onEntered();
                await gate;
              }
              return res;
            },
            async transaction<R>(nestedFn: (ntx: Database) => Promise<R>): Promise<R> {
              return nestedFn(wrappedTx);
            },
          } as unknown as Database;
          return fn(wrappedTx);
        });
      },
    } as unknown as Database);

    // ── Direction A: Folder delete holds share lock (after DELETE FROM cloud_doc_shares, BEFORE DELETE FROM cloud_docs / COMMIT) while child doc delete runs on Connection 2 ──
    const rootA = await createCloudDocFolder(adminDb, { userId: 'mp-owner', name: `DelRootA_${suffix}` });
    const childA = await createCloudDocFolder(adminDb, { userId: 'mp-owner', name: `DelChildA_${suffix}`, parentId: rootA.id });
    const docA1 = `cdoc_del_a1_${suffix}`;
    const docA2 = `cdoc_del_a2_${suffix}`;
    for (const id of [docA1, docA2]) {
      const storageKey = buildCloudDocStorageKey('mp-owner', id, 1);
      const written = await storage.write(storageKey, bytes);
      await insertCloudDoc(adminDb, {
        id,
        userId: 'mp-owner',
        folderId: childA.id,
        name: `${id}.docx`,
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: written.sizeBytes,
        contentSha256: written.sha256,
        storageKey,
      });
    }
    await upsertCloudDocShare(adminDb, {
      targetKind: 'doc',
      targetId: docA1,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'editor',
      allowDownload: true,
      createdBy: 'mp-owner',
    });
    await upsertCloudDocShare(adminDb, {
      targetKind: 'folder',
      targetId: rootA.id,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'viewer',
      allowDownload: true,
      createdBy: 'mp-owner',
    });

    let folderEnteredPauseA!: () => void;
    const folderPausedA = new Promise<void>((r) => { folderEnteredPauseA = r; });
    let releaseFolderA!: () => void;
    const folderGateA = new Promise<void>((r) => { releaseFolderA = r; });

    let docSettledA = false;
    let docDeletePromiseA!: Promise<Awaited<ReturnType<typeof deleteCloudDocRecord>>>;
    try {
      const pausedFolderDbA = withPostShareDeletePause(
        dbA,
        (sql) => sql.includes("DELETE FROM cloud_doc_shares WHERE target_kind = 'doc'"),
        () => folderEnteredPauseA(),
        folderGateA,
      );
      const folderDeletePromiseA = deleteCloudDocFolderTree(pausedFolderDbA, 'mp-owner', rootA.id);
      await folderPausedA;

      docDeletePromiseA = deleteCloudDocRecord(dbB, docA1, 'mp-owner').then((res) => {
        docSettledA = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(docSettledA).toBe(false);

      releaseFolderA();
      const [folderResA, docResA] = await Promise.all([folderDeletePromiseA, docDeletePromiseA]);
      expect(folderResA?.deletedFolderIds).toEqual(expect.arrayContaining([rootA.id, childA.id]));
      expect(docResA).toBeNull();
    } finally {
      releaseFolderA();
    }

    expect(await adminDb.query('SELECT id FROM cloud_docs WHERE id = ANY($1::text[])', [[docA1, docA2]])).toHaveLength(0);
    expect(await adminDb.query('SELECT id FROM cloud_doc_folders WHERE id = ANY($1::text[])', [[rootA.id, childA.id]])).toHaveLength(0);
    expect(await adminDb.query(
      "SELECT id FROM cloud_doc_shares WHERE (target_kind = 'doc' AND target_id = ANY($1::text[])) OR (target_kind = 'folder' AND target_id = ANY($2::text[]))",
      [[docA1, docA2], [rootA.id, childA.id]],
    )).toHaveLength(0);

    // ── Direction B (exact Cx1 deadlock reproducer): child doc delete pauses holding cloud_docs + cloud_doc_shares row locks BEFORE COMMIT while folder tree delete runs on Connection 1 ──
    const rootB = await createCloudDocFolder(adminDb, { userId: 'mp-owner', name: `DelRootB_${suffix}` });
    const childB = await createCloudDocFolder(adminDb, { userId: 'mp-owner', name: `DelChildB_${suffix}`, parentId: rootB.id });
    const docB1 = `cdoc_del_b1_${suffix}`;
    const docB2 = `cdoc_del_b2_${suffix}`;
    for (const id of [docB1, docB2]) {
      const storageKey = buildCloudDocStorageKey('mp-owner', id, 1);
      const written = await storage.write(storageKey, bytes);
      await insertCloudDoc(adminDb, {
        id,
        userId: 'mp-owner',
        folderId: childB.id,
        name: `${id}.docx`,
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: written.sizeBytes,
        contentSha256: written.sha256,
        storageKey,
      });
    }
    await upsertCloudDocShare(adminDb, {
      targetKind: 'doc',
      targetId: docB1,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'editor',
      allowDownload: true,
      createdBy: 'mp-owner',
    });
    await upsertCloudDocShare(adminDb, {
      targetKind: 'folder',
      targetId: rootB.id,
      shareMode: 'user',
      targetUserId: 'mp-bob',
      role: 'viewer',
      allowDownload: true,
      createdBy: 'mp-owner',
    });

    let docEnteredPauseB!: () => void;
    const docPausedB = new Promise<void>((r) => { docEnteredPauseB = r; });
    let releaseDocB!: () => void;
    const docGateB = new Promise<void>((r) => { releaseDocB = r; });

    let folderSettledB = false;
    let folderDeletePromiseB!: Promise<Awaited<ReturnType<typeof deleteCloudDocFolderTree>>>;
    try {
      const pausedDocDbB = withPostShareDeletePause(
        dbB,
        (sql) => sql.includes("DELETE FROM cloud_doc_shares WHERE target_kind = 'doc'"),
        () => docEnteredPauseB(),
        docGateB,
      );
      const docDeletePromiseB = deleteCloudDocRecord(pausedDocDbB, docB1, 'mp-owner');
      await docPausedB;

      folderDeletePromiseB = deleteCloudDocFolderTree(dbA, 'mp-owner', rootB.id).then((res) => {
        folderSettledB = true;
        return res;
      });
      // Folder tree delete MUST block on cloud_docs FOR UPDATE (before touching cloud_doc_shares), with zero 40P01 deadlock!
      await new Promise((r) => setTimeout(r, 150));
      expect(folderSettledB).toBe(false);

      releaseDocB();
      const [docResB, folderResB] = await Promise.all([docDeletePromiseB, folderDeletePromiseB]);
      expect(docResB?.id).toBe(docB1);
      expect(folderResB?.deletedFolderIds).toEqual(expect.arrayContaining([rootB.id, childB.id]));
    } finally {
      releaseDocB();
    }

    expect(await adminDb.query('SELECT id FROM cloud_docs WHERE id = ANY($1::text[])', [[docB1, docB2]])).toHaveLength(0);
    expect(await adminDb.query('SELECT id FROM cloud_doc_folders WHERE id = ANY($1::text[])', [[rootB.id, childB.id]])).toHaveLength(0);
    expect(await adminDb.query(
      "SELECT id FROM cloud_doc_shares WHERE (target_kind = 'doc' AND target_id = ANY($1::text[])) OR (target_kind = 'folder' AND target_id = ANY($2::text[]))",
      [[docB1, docB2], [rootB.id, childB.id]],
    )).toHaveLength(0);
  }, 30_000);
});
