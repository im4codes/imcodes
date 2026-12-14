import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { buildApp } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { MigrationDirtyStateError, markMigrationResolved, runMigrations, runMigrationsDetailed, verifyMigrationsUpToDate } from '../src/db/migrate.js';
import { splitSqlStatements } from '../src/db/sql-lexer.js';
import { createServer as createDbServer, createUser, upsertDbSession } from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import { randomHex, sha256Hex } from '../src/security/crypto.js';
import {
  cancelCollabDeliveryRetriesForTests,
  ensureCollabRuntimeHooksRegistered,
  setCollabDeliveryRetryDelaysForTests,
} from '../src/routes/collab.js';
import { WsBridge } from '../src/ws/bridge.js';
import { DaemonPodRebalancer, daemonPodRebalancer } from '../src/ws/daemon-pod-rebalance.js';
import { ServerLink } from '../../src/daemon/server-link.js';
import { SqliteCollabSeenStore, drainPendingCollabOnReconnect, handleCollabDeliverFrame } from '../../src/daemon/collab-inbound.js';
import { COLLAB_ERRORS, COLLAB_LIMITS, COLLAB_WS_MSG } from '../../shared/cross-server-collab.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

const INITDB_BIN = '/opt/homebrew/bin/initdb';
const PGCTL_BIN = '/opt/homebrew/bin/pg_ctl';
function copyMigrationsBeforeVersion(targetDir: string, maxVersionExclusive: number): void {
  mkdirSync(targetDir, { recursive: true });
  const sourceDir = resolve(__dirname, '../src/db/migrations');
  for (const entry of readdirSync(sourceDir)) {
    const match = /^(\d+)_.+\.sql$/.exec(entry);
    if (!match) continue;
    const version = Number.parseInt(match[1]!, 10);
    if (version < maxVersionExclusive) {
      copyFileSync(join(sourceDir, entry), join(targetDir, entry));
    }
  }
}

const HAS_LOCAL_PG = existsSync(INITDB_BIN) && existsSync(PGCTL_BIN);
const HAS_EXTERNAL_PG = Boolean(process.env.TEST_DATABASE_URL);

async function getFreeTcpPort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to bind ephemeral TCP port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const describeRealPg = (HAS_EXTERNAL_PG || HAS_LOCAL_PG) ? describe : describe.skip;

describeRealPg('cross-server collab real PostgreSQL + cross-pod LISTEN/NOTIFY + ServerLink WS E2E', () => {
  let tmpRoot = '';
  let pgDataDir = '';
  let pgSockDir = '';
  let pgLogFile = '';
  let pgStartedLocally = false;
  let pgUrl = '';
  let db: Database;
  let prevImcodesHome: string | undefined;

  let httpServer: HttpServer | null = null;
  let wss: WebSocketServer | null = null;
  let baseUrl = '';
  let podBRebalancer: DaemonPodRebalancer | null = null;
  let serverLink: ServerLink | null = null;

  const tag = randomHex(4);
  const USER_ID = `pg-user-${tag}`;
  const SRC_ID = `pg-srv-src-${tag}`;
  const SRC_TOKEN = `pg-tok-src-${tag}`;
  const TGT_ID = `pg-srv-tgt-${tag}`;
  const TGT_TOKEN = `pg-tok-tgt-${tag}`;

  beforeAll(async () => {
    ensureCollabRuntimeHooksRegistered();
    tmpRoot = mkdtempSync(join(tmpdir(), 'collab-real-pg-'));
    prevImcodesHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = join(tmpRoot, 'imcodes-home');

    if (process.env.TEST_DATABASE_URL) {
      pgUrl = process.env.TEST_DATABASE_URL;
    } else {
      pgDataDir = join(tmpRoot, 'pgdata');
      pgSockDir = join(tmpRoot, 'pgsock');
      pgLogFile = join(tmpRoot, 'postgres.log');
      const pgPort = await getFreeTcpPort();
      const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
      execFileSync('mkdir', ['-p', pgSockDir]);
      execFileSync(INITDB_BIN, ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
        stdio: 'pipe',
        env: pgEnv,
      });
      execFileSync(PGCTL_BIN, [
        '-D', pgDataDir,
        '-l', pgLogFile,
        '-w',
        '-o', `-k ${pgSockDir} -p ${pgPort} -h 127.0.0.1`,
        'start',
      ], { stdio: 'pipe', env: pgEnv });
      pgStartedLocally = true;
      pgUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
    }

    db = createDatabase(pgUrl, { max: 16 });
  }, 60_000);

  afterAll(async () => {
    try {
      serverLink?.disconnect();
    } catch { /* ignore */ }
    await podBRebalancer?.stop().catch(() => {});
    WsBridge.disposeAll();
    if (wss) {
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      await new Promise<void>((resolveClose) => wss!.close(() => resolveClose()));
    }
    if (httpServer) {
      try { httpServer.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise<void>((resolveClose) => httpServer!.close(() => resolveClose()));
    }
    await db?.close().catch(() => {});
    if (pgStartedLocally && pgDataDir) {
      try {
        execFileSync(PGCTL_BIN, ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
          stdio: 'pipe',
          env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
        });
      } catch { /* ignore */ }
    }
    if (prevImcodesHome === undefined) {
      delete process.env.IMCODES_HOME;
    } else {
      process.env.IMCODES_HOME = prevImcodesHome;
    }
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('applies Migration 148 cleanly on pre-existing data, recovers idempotently from partial DDL, and enforces real PG concurrent idempotency', async () => {
    // Prepare pre-148 schema (< 148, excluding 148/152/153) so we explicitly prove upgrading pre-existing data through 148 -> latest.
    const pre148Dir = join(tmpRoot, 'migrations-pre-148');
    copyMigrationsBeforeVersion(pre148Dir, 148);

    await runMigrations(db, { publicDir: pre148Dir });

    const now = Date.now();
    await createUser(db, USER_ID, `pguser-${tag}`, 'hash', 'PG User');
    await createDbServer(db, SRC_ID, USER_ID, 'laptop-pg', sha256Hex(SRC_TOKEN), null);
    await createDbServer(db, TGT_ID, USER_ID, 'macmini-pg', sha256Hex(TGT_TOKEN), null);
    await db.execute("UPDATE servers SET status = 'online', last_heartbeat_at = $2 WHERE id IN ($1, $3)", [SRC_ID, now, TGT_ID]);
    await upsertDbSession(
      db,
      `sess-src-${tag}`,
      SRC_ID,
      'deck_codedeck_brain',
      'Laptop Checkout',
      'brain',
      'claude-code',
      '/Users/alice/src/codedeck',
      'idle',
    );
    await upsertDbSession(
      db,
      `sess-tgt-${tag}`,
      TGT_ID,
      'deck_codedeck_brain',
      'MacMini Checkout',
      'brain',
      'claude-code',
      '/opt/repos/codedeck',
      'idle',
    );

    // Apply all migrations including 148 on existing rows:
    await runMigrations(db);

    const existingServers = await db.query<{ id: string }>('SELECT id FROM servers WHERE user_id = $1 ORDER BY id', [USER_ID]);
    expect(existingServers.map((r) => r.id).sort()).toEqual([SRC_ID, TGT_ID].sort());

    // Insert a seeded collab row, simulate partial DDL interruption (drop column + pending index),
    // and re-execute 148_cross_server_collab.sql to prove IF NOT EXISTS / ADD COLUMN IF NOT EXISTS idempotency!
    await db.execute(
      `INSERT INTO cross_server_collab_messages (
         id, user_id, from_server_id, from_server_name, from_session, from_project,
         to_server_id, to_session, to_project, correlation_id, reply_to_message_id,
         reply_to_session, idempotency_key, body, status, created_at, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        'seed-msg-1', USER_ID, SRC_ID, 'laptop-pg', 'deck_codedeck_brain', 'codedeck',
        TGT_ID, 'deck_codedeck_brain', 'codedeck', 'seed-corr-1', null,
        'deck_codedeck_brain', 'seed-idem-1', 'preserved row', 'delivered', now - 1000, now + 60_000,
      ],
    );
    await db.exec('DROP INDEX IF EXISTS idx_collab_messages_to_pending; ALTER TABLE cross_server_collab_messages DROP COLUMN IF EXISTS reply_to_session;');

    const sql148 = readFileSync(resolve(__dirname, '../src/db/migrations/148_cross_server_collab.sql'), 'utf8');
    for (const stmt of splitSqlStatements(sql148)) {
      await db.exec(stmt.raw);
    }

    const restoredRow = await db.queryOne<{ id: string; reply_to_session: string | null }>(
      'SELECT id, reply_to_session FROM cross_server_collab_messages WHERE id = $1',
      ['seed-msg-1'],
    );
    expect(restoredRow?.id).toBe('seed-msg-1');
    const idxRow = await db.queryOne<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'cross_server_collab_messages' AND indexname = 'idx_collab_messages_to_pending'",
    );
    expect(idxRow?.indexname).toBe('idx_collab_messages_to_pending');

    // Concurrent idempotent double-write against real PostgreSQL UNIQUE INDEX:
    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'collab-real-pg-jwt-signing-key-32bytes',
      BOT_ENCRYPTION_KEY: 'b'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://127.0.0.1',
    } as unknown as Env;
    const app = buildApp(env);

    const reqBody = JSON.stringify({
      targetServer: TGT_ID,
      fromSession: 'deck_codedeck_brain',
      fromProject: 'Laptop Checkout',
      fromProjectRoot: '/Users/alice/src/codedeck',
      idempotencyKey: 'concurrent-idem-1',
      correlationId: 'x'.repeat(128),
      message: 'Concurrent double write payload',
    });
    const reqHeaders = {
      Authorization: `Bearer ${SRC_TOKEN}`,
      [SERVER_ID_HEADER]: SRC_ID,
      'Content-Type': 'application/json',
    };
    const [r1, r2] = await Promise.all([
      app.request('/api/collab/messages', { method: 'POST', headers: reqHeaders, body: reqBody }),
      app.request('/api/collab/messages', { method: 'POST', headers: reqHeaders, body: reqBody }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    const j1 = await r1.json() as { messageId: string; deduplicated?: boolean; correlationId: string };
    const j2 = await r2.json() as { messageId: string; deduplicated?: boolean; correlationId: string };
    expect(j1.messageId).toBe(j2.messageId);
    expect(j1.correlationId).toBe('x'.repeat(128));

    const cntRow = await db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM cross_server_collab_messages WHERE from_server_id = $1 AND idempotency_key = $2',
      [SRC_ID, 'concurrent-idem-1'],
    );
    expect(cntRow?.cnt).toBe(1);

    // Conflicting idempotencyKey with different body fails closed 409 in real PG:
    const conflictRes = await app.request('/api/collab/messages', {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({
        targetServer: TGT_ID,
        fromSession: 'deck_codedeck_brain',
        fromProject: 'Laptop Checkout',
        fromProjectRoot: '/Users/alice/src/codedeck',
        idempotencyKey: 'concurrent-idem-1',
        message: 'DIFFERENT BODY',
      }),
    });
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json() as { error: string }).error).toBe(COLLAB_ERRORS.IDEMPOTENCY_CONFLICT);
  }, 60_000);

  it('delivers cross-pod via real PG LISTEN/NOTIFY -> WsBridge -> ServerLink WS ACK and drains offline backlog across reconnect', async () => {
    const env = {
      DB: db,
      JWT_SIGNING_KEY: 'collab-real-pg-jwt-signing-key-32bytes',
      BOT_ENCRYPTION_KEY: 'b'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://127.0.0.1',
    } as unknown as Env;
    const app = buildApp(env);

    // Start real HTTP + WebSocket server bound to an ephemeral port:
    const reqListener = getRequestListener(app.fetch);
    httpServer = createServer(reqListener);
    wss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const match = url.pathname.match(/^\/api\/server\/([^/]+)\/ws$/);
      if (!match) {
        socket.destroy();
        return;
      }
      const sid = decodeURIComponent(match[1]!);
      wss!.handleUpgrade(req, socket, head, (ws) => {
        WsBridge.get(sid).handleDaemonConnection(ws, db, env);
      });
    });

    await new Promise<void>((resolveListen) => {
      httpServer!.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('HTTP server address missing');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Start Pod B real PG LISTEN worker (different podId from default daemonPodRebalancer Pod A):
    podBRebalancer = new DaemonPodRebalancer({ podId: () => `pod-b-${tag}` });
    await podBRebalancer.start(pgUrl, db);
    await waitForCondition(() => podBRebalancer!.isPgListening(), 10_000, 'podB PG LISTEN');

    // Clean pending rows from test 1 before running WS delivery tests:
    await db.execute('DELETE FROM cross_server_collab_messages WHERE to_server_id = $1', [TGT_ID]);

    // Connect REAL daemon ServerLink for target TGT_ID:
    const seenStore = new SqliteCollabSeenStore(join(tmpRoot, 'tgt-inbound.sqlite'));
    const deliveredTexts: string[] = [];
    let throwOnlineOnce = false;
    const dispatchMessageMock = async (_target: unknown, text: string) => {
      if (throwOnlineOnce && text.includes('Online stay-connected transient recovery!')) {
        throwOnlineOnce = false;
        throw new Error('transient daemon dispatch failure while connected');
      }
      deliveredTexts.push(text);
      return 'queued';
    };
    const getSessionFn = (name: string) => (
      name === 'deck_codedeck_brain'
        ? {
            name,
            projectName: 'MacMini Checkout',
            projectDir: '/opt/repos/codedeck',
            role: 'brain' as const,
            agentType: 'claude-code' as const,
            state: 'idle' as const,
            reconciles: 0,
            label: null,
          }
        : undefined
    ) as never;
    const tgtClientDeps = {
      loadCredential: async () => ({ serverUrl: baseUrl, serverId: TGT_ID, token: TGT_TOKEN }),
    };

    serverLink = new ServerLink({
      workerUrl: baseUrl,
      serverId: TGT_ID,
      token: TGT_TOKEN,
    });
    serverLink.onMessage((msg) => {
      void handleCollabDeliverFrame(msg, serverLink, {
        seenStore,
        getSession: getSessionFn,
        dispatchMessage: dispatchMessageMock,
        sendHttpAck: async (id) => {
          const { collabAckMessageHttp } = await import('../../src/daemon/collab-client.js');
          await collabAckMessageHttp(id, tgtClientDeps);
        },
      });
    });
    serverLink.connect();
    await waitForCondition(() => serverLink!.isConnected() && WsBridge.get(TGT_ID).isDaemonConnected(), 10_000, 'ServerLink connected');

    // 1. Real PG LISTEN/NOTIFY cross-pod path:
    // Force Pod A's POST handler to behave as a pod NOT holding TGT_ID's WS socket (`isDaemonConnected` -> false once),
    // so POST inserts into real PG and emits real `SELECT pg_notify('imcodes_cross_server_collab', ...)`,
    // waking Pod B's real PG LISTEN connection -> deliverPendingCollabMessageOnPod -> real WS push -> ServerLink -> real WS collab.ack -> real PG status='delivered'!
    const tgtBridge = WsBridge.get(TGT_ID);
    const origIsConnected = tgtBridge.isDaemonConnected.bind(tgtBridge);
    const isConnectedSpy = vi.spyOn(tgtBridge, 'isDaemonConnected')
      .mockImplementationOnce(() => false)
      .mockImplementation(() => origIsConnected());

    // Note: default daemonPodRebalancer has its own podId (Pod A) while podBRebalancer has `pod-b-${tag}`, so PG NOTIFY reaches Pod B!
    const send1Res = await fetch(`${baseUrl}/api/collab/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SRC_TOKEN}`,
        [SERVER_ID_HEADER]: SRC_ID,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetServer: TGT_ID,
        fromSession: 'deck_codedeck_brain',
        fromProject: 'Laptop Checkout',
        fromProjectRoot: '/Users/alice/src/codedeck',
        correlationId: 'c'.repeat(128),
        message: 'Real cross-pod PG LISTEN/NOTIFY delivery!',
      }),
    });
    expect(send1Res.status).toBe(201);
    const send1Json = await send1Res.json() as { status: string; messageId: string };
    expect(send1Json.status).toBe('dispatched');
    isConnectedSpy.mockRestore();

    // Wait for real WS push -> ServerLink -> local dispatch -> real WS ACK -> real PostgreSQL UPDATE!
    await waitForCondition(async () => {
      const row = await db.queryOne<{ status: string; delivered_at: number | null }>(
        'SELECT status, delivered_at FROM cross_server_collab_messages WHERE id = $1',
        [send1Json.messageId],
      );
      return row?.status === 'delivered' && row.delivered_at != null;
    }, 10_000, 'real PG status=delivered after WS ACK');

    expect(deliveredTexts).toHaveLength(1);
    expect(deliveredTexts[0]).toContain(`correlationId="${'c'.repeat(128)}"`);
    expect(deliveredTexts[0]).toContain('Real cross-pod PG LISTEN/NOTIFY delivery!');

    // 2. Real offline queueing + ServerLink reconnect + multi-page pending drain + ACK in real PostgreSQL:
    serverLink.disconnect();
    await waitForCondition(() => !WsBridge.get(TGT_ID).isDaemonConnected(), 5_000, 'ServerLink disconnected');
    await db.execute("UPDATE servers SET status = 'offline', last_heartbeat_at = $2 WHERE id = $1", [TGT_ID, Date.now() - 3600_000]);

    const offlineIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const offRes = await fetch(`${baseUrl}/api/collab/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SRC_TOKEN}`,
          [SERVER_ID_HEADER]: SRC_ID,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          targetServer: TGT_ID,
          fromSession: 'deck_codedeck_brain',
          fromProject: 'Laptop Checkout',
          fromProjectRoot: '/Users/alice/src/codedeck',
          message: `Offline backlog item #${i}`,
        }),
      });
      expect(offRes.status).toBe(201);
      const offJson = await offRes.json() as { status: string; messageId: string };
      expect(offJson.status).toBe('queued_offline');
      offlineIds.push(offJson.messageId);
    }

    // Reconnect ServerLink cleanly and run real paginated drainPendingCollabOnReconnect (limit=2 across 2 pages):
    const serverLink2 = new ServerLink({
      workerUrl: baseUrl,
      serverId: TGT_ID,
      token: TGT_TOKEN,
    });
    serverLink = serverLink2;
    serverLink2.onMessage((msg) => {
      void handleCollabDeliverFrame(msg, serverLink2, {
        seenStore,
        getSession: getSessionFn,
        dispatchMessage: dispatchMessageMock,
        retryDelaysMs: [25, 50],
        fetchPendingPage: async (cursor) => {
          const { collabFetchPendingMessages } = await import('../../src/daemon/collab-client.js');
          return collabFetchPendingMessages({ limit: 10, cursor }, tgtClientDeps);
        },
        sendHttpAck: async (id) => {
          const { collabAckMessageHttp } = await import('../../src/daemon/collab-client.js');
          await collabAckMessageHttp(id, tgtClientDeps);
        },
      });
    });
    serverLink2.connect();
    await waitForCondition(() => serverLink2.isConnected() && WsBridge.get(TGT_ID).isDaemonConnected(), 10_000, 'ServerLink2 reconnected');

    // Run paginated HTTP drain with page limit=2 (covers cursor pagination + dedup against WS push):
    await drainPendingCollabOnReconnect(serverLink2, {
      seenStore,
      getSession: getSessionFn,
      dispatchMessage: dispatchMessageMock,
      fetchPendingPage: async (cursor) => {
        const { collabFetchPendingMessages } = await import('../../src/daemon/collab-client.js');
        return collabFetchPendingMessages({ limit: 2, cursor }, tgtClientDeps);
      },
      sendHttpAck: async (id) => {
        const { collabAckMessageHttp } = await import('../../src/daemon/collab-client.js');
        await collabAckMessageHttp(id, tgtClientDeps);
      },
    });

    await waitForCondition(async () => {
      const pending = await db.query<{ id: string }>(
        "SELECT id FROM cross_server_collab_messages WHERE to_server_id = $1 AND status = 'pending'",
        [TGT_ID],
      );
      return pending.length === 0;
    }, 10_000, 'all 3 offline messages ACKed as delivered in PG');

    // Total unique deliveries: 1 (PG NOTIFY live) + 3 (offline reconnect) = 4, ZERO duplicates!
    expect(deliveredTexts).toHaveLength(4);

    // 3. Transient online cross-pod notify failure recovers automatically via server delivery retry + real PG NOTIFY -> WS ACK -> status='delivered':
    setCollabDeliveryRetryDelaysForTests([25, 60]);
    let hideLocalBridge = true;
    const tgtBridge2 = WsBridge.get(TGT_ID);
    const origIsConn3 = tgtBridge2.isDaemonConnected.bind(tgtBridge2);
    const connSpy3 = vi.spyOn(tgtBridge2, 'isDaemonConnected').mockImplementation(() => (hideLocalBridge ? false : origIsConn3()));
    const realPublish = daemonPodRebalancer.publishCollabNotify.bind(daemonPodRebalancer);
    const pubSpy3 = vi.spyOn(daemonPodRebalancer, 'publishCollabNotify')
      .mockResolvedValueOnce(false)
      .mockImplementation(realPublish);
    const sendRetryRes = await fetch(`${baseUrl}/api/collab/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SRC_TOKEN}`,
        [SERVER_ID_HEADER]: SRC_ID,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetServer: TGT_ID,
        fromSession: 'deck_codedeck_brain',
        fromProject: 'Laptop Checkout',
        fromProjectRoot: '/Users/alice/src/codedeck',
        message: 'PG retry after transient notify failure!',
      }),
    });
    hideLocalBridge = false;
    expect(sendRetryRes.status).toBe(201);
    const sendRetryJson = await sendRetryRes.json() as { status: string; messageId: string };
    expect(sendRetryJson.status).toBe('queued_offline');

    await waitForCondition(async () => {
      const row = await db.queryOne<{ status: string }>(
        'SELECT status FROM cross_server_collab_messages WHERE id = $1',
        [sendRetryJson.messageId],
      );
      return row?.status === 'delivered';
    }, 10_000, 'real PG status=delivered after transient notify retry');
    expect(deliveredTexts).toHaveLength(5);
    expect(deliveredTexts[4]).toContain('PG retry after transient notify failure!');

    // 4. Online stays connected across transient local dispatch exception: server missing-ACK watchdog / daemon recovery settles PG row once without reconnect:
    throwOnlineOnce = true;
    const sendOnlineRecoverRes = await fetch(`${baseUrl}/api/collab/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SRC_TOKEN}`,
        [SERVER_ID_HEADER]: SRC_ID,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetServer: TGT_ID,
        fromSession: 'deck_codedeck_brain',
        fromProject: 'Laptop Checkout',
        fromProjectRoot: '/Users/alice/src/codedeck',
        message: 'Online stay-connected transient recovery!',
      }),
    });
    expect(sendOnlineRecoverRes.status).toBe(201);
    const sendOnlineRecoverJson = await sendOnlineRecoverRes.json() as { status: string; messageId: string };
    expect(sendOnlineRecoverJson.status).toBe('dispatched');
    await waitForCondition(async () => {
      const row = await db.queryOne<{ status: string }>(
        'SELECT status FROM cross_server_collab_messages WHERE id = $1',
        [sendOnlineRecoverJson.messageId],
      );
      return row?.status === 'delivered';
    }, 10_000, 'real PG status=delivered after online transient dispatch error while connected');
    expect(throwOnlineOnce).toBe(false);
    expect(deliveredTexts).toHaveLength(6);
    expect(deliveredTexts[5]).toContain('Online stay-connected transient recovery!');

    cancelCollabDeliveryRetriesForTests();
    setCollabDeliveryRetryDelaysForTests(null);
    pubSpy3.mockRestore();
    connSpy3.mockRestore();
    seenStore.close();
  }, 60_000);

  it('recovers invalid CONCURRENTLY indexes on 148_cross_server_collab.sql retry while preserving valid indexes and enforcing dirty recovery', async () => {
    const recoveryDbName = `collab_148_recovery_${tag}`;
    const recoveryRoot = mkdtempSync(join(tmpdir(), 'collab-148-recovery-'));
    const pre148Dir = join(recoveryRoot, 'migrations-pre-148');
    const upTo148Dir = join(recoveryRoot, 'migrations-up-to-148');
    copyMigrationsBeforeVersion(pre148Dir, 148);
    copyMigrationsBeforeVersion(upTo148Dir, 149);

    // Create an isolated database on the local/external PostgreSQL cluster so we test clean 148 DDL failure -> retry
    await db.exec(`CREATE DATABASE "${recoveryDbName}"`);
    const urlObj = new URL(pgUrl);
    urlObj.pathname = `/${recoveryDbName}`;
    const rdb = createDatabase(urlObj.toString(), { max: 4 });

    try {
      await runMigrations(rdb, { publicDir: pre148Dir, quiet: true });
      const now = Date.now();
      await createUser(rdb, 'rec-u1', `rec-u1-${tag}`, 'hash', 'Recovery User');
      await createUser(rdb, 'rec-u2', `rec-u2-${tag}`, 'hash', 'Recovery User 2');
      await createDbServer(rdb, 'rec-src', 'rec-u1', 'rec-src-name', sha256Hex('tok-src'), null);
      await createDbServer(rdb, 'rec-tgt', 'rec-u1', 'rec-tgt-name', sha256Hex('tok-tgt'), null);

      const sql148 = readFileSync(resolve(__dirname, '../src/db/migrations/148_cross_server_collab.sql'), 'utf8');
      const stmts = splitSqlStatements(sql148);
      // Create table + columns (first 2 statements) and pre-create a valid pending index, then insert duplicate idempotency rows
      await rdb.exec(stmts[0]!.raw);
      await rdb.exec(stmts[1]!.raw);
      await rdb.exec(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collab_messages_to_pending ON cross_server_collab_messages (to_server_id, status, created_at, id)',
      );
      const validPendingBefore = await rdb.queryOne<{ oid: number; indisvalid: boolean }>(
        `SELECT i.indexrelid::int AS oid, i.indisvalid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relname = 'idx_collab_messages_to_pending'`,
      );
      expect(validPendingBefore?.indisvalid).toBe(true);

      const insertRowSql = `INSERT INTO cross_server_collab_messages (
         id, user_id, from_server_id, from_server_name, from_session, from_project,
         to_server_id, to_session, to_project, correlation_id, idempotency_key,
         body, status, created_at, expires_at
       ) VALUES ($1,'rec-u1','rec-src','src','s1','p1','rec-tgt','s2','p2',$2,'dup-key','hi','pending',$3,$4)`;
      await rdb.execute(insertRowSql, ['dup-1', 'c1', now, now + 60_000]);
      await rdb.execute(insertRowSql, ['dup-2', 'c2', now, now + 60_000]);

      // 1. Running 148 via runMigrationsDetailed fails on duplicate keys, records dirty failed state, and leaves invalid index
      await expect(runMigrationsDetailed(rdb, { publicDir: upTo148Dir, quiet: true })).rejects.toThrow();
      await expect(runMigrationsDetailed(rdb, { publicDir: upTo148Dir, quiet: true })).rejects.toThrowError(MigrationDirtyStateError);

      const invalidIdem = await rdb.queryOne<{ indisvalid: boolean }>(
        `SELECT i.indisvalid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relname = 'idx_collab_messages_idempotency'`,
      );
      expect(invalidIdem?.indisvalid).toBe(false);

      // 2. Remove duplicate row, retry 148 statements (cleanly drops ONLY invalid index, preserves valid pending index), then mark resolved
      await rdb.execute('DELETE FROM cross_server_collab_messages WHERE id = $1', ['dup-2']);
      for (const stmt of stmts) {
        await rdb.exec(stmt.raw);
      }

      const validIdemAfter = await rdb.queryOne<{ indisvalid: boolean }>(
        `SELECT i.indisvalid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relname = 'idx_collab_messages_idempotency'`,
      );
      expect(validIdemAfter?.indisvalid).toBe(true);

      const validPendingAfter = await rdb.queryOne<{ oid: number; indisvalid: boolean }>(
        `SELECT i.indexrelid::int AS oid, i.indisvalid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relname = 'idx_collab_messages_to_pending'`,
      );
      expect(validPendingAfter?.indisvalid).toBe(true);
      expect(validPendingAfter?.oid).toBe(validPendingBefore?.oid);

      await markMigrationResolved(rdb, '148_cross_server_collab.sql', { appliedBy: 'ops@imcodes' });

      // 3. On exact migration 148 state, the 2-column ON CONFLICT arbiter works against the recovered unique partial index
      const conflict148Res = await rdb.execute(
        `${insertRowSql} ON CONFLICT (from_server_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        ['dup-3', 'c3', now, now + 60_000],
      );
      expect(conflict148Res.changes).toBe(0);

      // 4. Upgrading through Migration 152+ replaces the 2-col arbiter with per-user 3-col idempotency
      await runMigrations(rdb, { quiet: true });
      await expect(verifyMigrationsUpToDate(rdb)).resolves.toMatchObject({ appliedCount: expect.any(Number) });

      const conflict152SameUserRes = await rdb.execute(
        `${insertRowSql} ON CONFLICT (from_server_id, user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        ['dup-4', 'c4', now, now + 60_000],
      );
      expect(conflict152SameUserRes.changes).toBe(0);

      const secondUserSql = `INSERT INTO cross_server_collab_messages (
         id, user_id, from_server_id, from_server_name, from_session, from_project,
         to_server_id, to_session, to_project, correlation_id, idempotency_key,
         body, status, created_at, expires_at
       ) VALUES ($1,'rec-u2','rec-src','src','s1','p1','rec-tgt','s2','p2',$2,'dup-key','hi','pending',$3,$4)
       ON CONFLICT (from_server_id, user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`;
      const conflict152OtherUserRes = await rdb.execute(secondUserSql, ['dup-other-user', 'c5', now, now + 60_000]);
      expect(conflict152OtherUserRes.changes).toBe(1);
    } finally {
      await rdb.close().catch(() => {});
      await db.exec(`DROP DATABASE IF EXISTS "${recoveryDbName}"`).catch(() => {});
      rmSync(recoveryRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
