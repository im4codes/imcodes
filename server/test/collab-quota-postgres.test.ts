import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { splitSqlStatements } from '../src/db/sql-lexer.js';
import {
  createServer as createDbServer,
  createSubSessionsBatch,
  createUser,
  getDbSessionByName,
  getSubSessionById,
  updateSessionsQuotaBatch,
  updateSubSession,
  updateSubSessionsQuotaBatch,
  upsertDbSession,
  upsertSubSessionWithResult,
} from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import { randomHex, sha256Hex } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { ensureCollabRuntimeHooksRegistered } from '../src/routes/collab.js';
import { sanitizeProviderQuotaMeta, sanitizeProviderQuotaText } from '../../shared/provider-quota.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

function findPgBinDir(): { initdb: string; pgCtl: string } | null {
  const candidates = [
    '/opt/homebrew/bin',
    '/usr/lib/postgresql/18/bin',
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/15/bin',
  ];
  for (const dir of candidates) {
    const initdb = join(dir, 'initdb');
    const pgCtl = join(dir, 'pg_ctl');
    if (existsSync(initdb) && existsSync(pgCtl)) return { initdb, pgCtl };
  }
  return null;
}

const PG_BINS = findPgBinDir();
const HAS_EXTERNAL_PG = Boolean(process.env.TEST_DATABASE_URL);
const describePg = (HAS_EXTERNAL_PG || PG_BINS) ? describe : describe.skip;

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

describePg('collab quota persistence & race safety on real PostgreSQL', () => {
  let tmpRoot = '';
  let pgDataDir = '';
  let pgSockDir = '';
  let pgLogFile = '';
  let pgStartedLocally = false;
  let adminExternalDb: Database | null = null;
  let isolatedDbName: string | null = null;
  let pgUrl = '';
  let db: Database;

  const tag = randomHex(4);
  const USER_ID = `pgq-user-${tag}`;
  const SRC_ID = `pgq-srv-src-${tag}`;
  const SRC_TOK = `pgq-tok-src-${tag}`;
  const TGT_ID = `pgq-srv-tgt-${tag}`;
  const TGT_TOK = `pgq-tok-tgt-${tag}`;

  function buildEnv(targetDb: Database = db): Env {
    return {
      DB: targetDb,
      DATABASE_URL: pgUrl,
      BOT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      JWT_SIGNING_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      NODE_ENV: 'test',
    } as Env;
  }

  async function attachMockDaemon(serverId: string, token: string, targetDb: Database = db) {
    const bridge = WsBridge.get(serverId);
    class MockWs extends EventEmitter {
      readyState = 1;
      send() {}
      close() {
        this.readyState = 3;
        this.emit('close');
      }
      terminate() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    const ws = new MockWs();
    bridge.handleDaemonConnection(ws as never, targetDb, buildEnv(targetDb));
    ws.emit('message', JSON.stringify({ type: 'auth', serverId, token }));
    for (let i = 0; i < 6; i += 1) await new Promise((r) => process.nextTick(r));
    await new Promise((r) => setImmediate(r));
    return {
      bridge,
      emitRaw: (frame: Record<string, unknown>) => ws.emit('message', JSON.stringify(frame)),
      close: () => ws.close(),
    };
  }

  async function waitFor<T>(fn: () => Promise<T | null | false | undefined>, timeoutMs = 4_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for PG condition');
  }

  beforeAll(async () => {
    ensureCollabRuntimeHooksRegistered();
    tmpRoot = mkdtempSync(join(tmpdir(), 'collab-quota-pg-'));
    if (process.env.TEST_DATABASE_URL) {
      isolatedDbName = `collab_quota_${tag}`;
      adminExternalDb = createDatabase(process.env.TEST_DATABASE_URL, { max: 2 });
      await adminExternalDb.exec(`CREATE DATABASE "${isolatedDbName}"`);
      const u = new URL(process.env.TEST_DATABASE_URL);
      u.pathname = `/${isolatedDbName}`;
      pgUrl = u.toString();
    } else if (PG_BINS) {
      pgDataDir = join(tmpRoot, 'pgdata');
      pgSockDir = join(tmpRoot, 'pgsock');
      pgLogFile = join(tmpRoot, 'postgres.log');
      const port = await getFreeTcpPort();
      const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
      execFileSync('mkdir', ['-p', pgSockDir]);
      execFileSync(PG_BINS.initdb, ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
        stdio: 'pipe',
        env: pgEnv,
      });
      execFileSync(PG_BINS.pgCtl, [
        '-D', pgDataDir,
        '-l', pgLogFile,
        '-w',
        '-o', `-k ${pgSockDir} -p ${port} -h 127.0.0.1`,
        'start',
      ], { stdio: 'pipe', env: pgEnv });
      pgStartedLocally = true;
      pgUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
    }

    db = createDatabase(pgUrl, { max: 8 });
    const migDir = resolve(__dirname, '../src/db/migrations');
    const files = readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      let raw = readFileSync(join(migDir, f), 'utf8');
      if (/vector|pg_trgm|pgcrypto/i.test(raw)) {
        raw = raw.replace(/\bvector\s*\(\s*\d+\s*\)/gi, 'text');
      }
      for (const st of splitSqlStatements(raw)) {
        try {
          await db.exec(st.raw);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Stock local PG16 lacks pgvector/pg_trgm/pgcrypto extensions unrelated to collab quota tables
          if (
            /extension "(vector|pg_trgm|pgcrypto)" is not available/.test(msg)
            || /operator class "(gin_trgm_ops|vector_cosine_ops)"/.test(msg)
            || /type "vector" does not exist/.test(msg)
            || /access method "hnsw" does not exist/.test(msg)
            || /function gen_random_uuid|shared_context_embeddings/i.test(msg)
          ) {
            continue;
          }
          throw err;
        }
      }
    }
    // Re-apply 150 idempotently
    const sql150 = readFileSync(join(migDir, '150_sessions_quota_metadata.sql'), 'utf8');
    for (const st of splitSqlStatements(sql150)) {
      await db.exec(st.raw);
    }

    const now = Date.now();
    await createUser(db, USER_ID, `pguser-${tag}`, 'hash', 'PG Quota User');
    await createDbServer(db, SRC_ID, USER_ID, 'k1-pg', sha256Hex(SRC_TOK), null);
    await createDbServer(db, TGT_ID, USER_ID, 'mini-pg', sha256Hex(TGT_TOK), null);
    await db.execute(
      'UPDATE servers SET status = $1, last_heartbeat_at = $2, node_role = $3 WHERE id IN ($4, $5)',
      ['online', now, NODE_ROLE.FULL, SRC_ID, TGT_ID],
    );
  }, 60_000);

  afterEach(() => {
    WsBridge.disposeAll();
  });

  afterAll(async () => {
    WsBridge.disposeAll();
    if (db) await db.close().catch(() => {});
    if (adminExternalDb && isolatedDbName) {
      await adminExternalDb.exec(`DROP DATABASE IF EXISTS "${isolatedDbName}"`).catch(() => {});
      await adminExternalDb.close().catch(() => {});
    }
    if (pgStartedLocally && PG_BINS && pgDataDir) {
      execFileSync(PG_BINS.pgCtl, ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe' });
    }
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  }, 30_000);

  it('stamps watermark on cold explicit clear over initially-empty rows so late cross-pod stale writes never resurrect', async () => {
    await upsertDbSession(db, 's-empty-main', SRC_ID, 'deck_empty_pg_brain', 'pgproj', 'brain', 'codex-sdk', '/tmp/pgproj', 'idle');
    await upsertSubSessionWithResult(db, 'sub-empty-1', SRC_ID, 'codex-sdk', null, '/tmp/pgproj', 'CxEmpty', null, null, 'deck_empty_pg_brain');

    const beforeMain = await getDbSessionByName(db, SRC_ID, 'deck_empty_pg_brain');
    expect(beforeMain?.quota_updated_at).toBeNull();

    // Cold WsBridge receives explicit nulls on initially-empty main & sub rows
    const conn = await attachMockDaemon(SRC_ID, SRC_TOK);
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_empty_pg_brain',
        state: 'idle',
        project: 'pgproj',
        agentType: 'codex-sdk',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
      }],
    });
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-empty-1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_empty_pg_brain',
      cwd: '/tmp/pgproj',
      quotaLabel: null,
      quotaUsageLabel: null,
      quotaMeta: null,
    });

    const mainAfterClear = await waitFor(async () => {
      const r = await getDbSessionByName(db, SRC_ID, 'deck_empty_pg_brain');
      return r?.quota_updated_at != null ? r : null;
    });
    const subAfterClear = await waitFor(async () => {
      const r = await getSubSessionById(db, 'sub-empty-1', SRC_ID);
      return r?.quota_updated_at != null ? r : null;
    });
    expect(mainAfterClear.quota_label).toBeNull();
    expect(subAfterClear.quota_label).toBeNull();

    // Delayed older 77% writes arriving from another Pod MUST be rejected on BOTH tables
    const rejectedMain = await updateSessionsQuotaBatch(db, SRC_ID, [{
      key: 'deck_empty_pg_brain',
      quotaLabel: '7d 77%',
      quotaUsageLabel: '4/5',
      quotaMeta: { primary: { usedPercent: 77, windowDurationMins: 10_080 } },
      quotaUpdatedAt: Number(mainAfterClear.quota_updated_at) - 1000,
      expectedAgentType: 'codex-sdk',
    }]);
    expect(rejectedMain?.size).toBe(0);
    expect((await getDbSessionByName(db, SRC_ID, 'deck_empty_pg_brain'))?.quota_label).toBeNull();

    const rejectedSub = await updateSubSessionsQuotaBatch(db, SRC_ID, [{
      key: 'sub-empty-1',
      quotaLabel: '7d 77%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 77, windowDurationMins: 10_080 } },
      quotaUpdatedAt: Number(subAfterClear.quota_updated_at) - 1000,
      expectedAgentType: 'codex-sdk',
    }]);
    expect(rejectedSub?.size).toBe(0);
    expect((await getSubSessionById(db, 'sub-empty-1', SRC_ID))?.quota_label).toBeNull();

    // Subsequent newer real observation succeeds cleanly
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_empty_pg_brain',
        state: 'idle',
        project: 'pgproj',
        agentType: 'codex-sdk',
        quotaLabel: '7d 15%',
        quotaMeta: { primary: { usedPercent: 15, windowDurationMins: 10_080 } },
      }],
    });
    await waitFor(async () => (await getDbSessionByName(db, SRC_ID, 'deck_empty_pg_brain'))?.quota_label === '7d 15%');
  }, 30_000);

  it('rejects in-flight old-provider quota writes across main, sub-session single & batch switches and commits valid Unicode JSONB + cross-pod GET /targets', async () => {
    const t0 = Date.now() + 10_000;
    await upsertDbSession(db, 's-switch-main', SRC_ID, 'deck_switch_pg_brain', 'pgproj', 'brain', 'codex-sdk', '/tmp/pgproj', 'idle');
    await upsertSubSessionWithResult(db, 'sub-sw-1', SRC_ID, 'codex-sdk', null, '/tmp/pgproj', 'Cx1', null, null, 'deck_switch_pg_brain');
    await createSubSessionsBatch(db, [{
      id: 'sub-sw-2',
      serverId: SRC_ID,
      type: 'codex-sdk',
      shellBin: null,
      cwd: '/tmp/pgproj',
      label: 'Cx2',
      ccSessionId: null,
      parentSession: 'deck_switch_pg_brain',
    }]);

    // Seed initial codex-sdk quota at t0
    await updateSessionsQuotaBatch(db, SRC_ID, [{
      key: 'deck_switch_pg_brain',
      quotaLabel: '7d 22%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
      quotaUpdatedAt: t0,
      expectedAgentType: 'codex-sdk',
    }]);
    await updateSubSessionsQuotaBatch(db, SRC_ID, [
      {
        key: 'sub-sw-1',
        quotaLabel: '7d 22%',
        quotaUsageLabel: null,
        quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        quotaUpdatedAt: t0,
        expectedAgentType: 'codex-sdk',
      },
      {
        key: 'sub-sw-2',
        quotaLabel: '7d 24%',
        quotaUsageLabel: null,
        quotaMeta: { primary: { usedPercent: 24, windowDurationMins: 10_080 } },
        quotaUpdatedAt: t0,
        expectedAgentType: 'codex-sdk',
      },
    ]);

    // Switch providers (main, sub single via updateSubSession & upsertSubSessionWithResult, sub batch via createSubSessionsBatch)
    await upsertDbSession(db, 's-switch-main', SRC_ID, 'deck_switch_pg_brain', 'pgproj', 'brain', 'claude-code-sdk', '/tmp/pgproj', 'idle');
    await updateSubSession(db, 'sub-sw-1', SRC_ID, { type: 'claude-code-sdk' });
    await createSubSessionsBatch(db, [{
      id: 'sub-sw-2',
      serverId: SRC_ID,
      type: 'agy-sdk',
      shellBin: null,
      cwd: '/tmp/pgproj',
      label: 'Cx2',
      ccSessionId: null,
      parentSession: 'deck_switch_pg_brain',
    }]);

    // Watermark must remain non-NULL and quota_* cleared
    const mainSwitched = await getDbSessionByName(db, SRC_ID, 'deck_switch_pg_brain');
    const sub1Switched = await getSubSessionById(db, 'sub-sw-1', SRC_ID);
    const sub2Switched = await getSubSessionById(db, 'sub-sw-2', SRC_ID);
    expect(mainSwitched?.quota_label).toBeNull();
    expect(Number(mainSwitched?.quota_updated_at)).toBeGreaterThanOrEqual(t0);
    expect(sub1Switched?.quota_label).toBeNull();
    expect(Number(sub1Switched?.quota_updated_at)).toBeGreaterThanOrEqual(t0);
    expect(sub2Switched?.quota_label).toBeNull();
    expect(Number(sub2Switched?.quota_updated_at)).toBeGreaterThanOrEqual(t0);

    // Delayed/in-flight codex-sdk writes (both T-1000 AND T+5000 with expectedAgentType='codex-sdk') MUST BE REJECTED!
    const lateMainTs = await updateSessionsQuotaBatch(db, SRC_ID, [{
      key: 'deck_switch_pg_brain',
      quotaLabel: '7d 12%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
      quotaUpdatedAt: t0 - 1000,
    }]);
    const lateMainTyped = await updateSessionsQuotaBatch(db, SRC_ID, [{
      key: 'deck_switch_pg_brain',
      quotaLabel: '7d 12%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
      quotaUpdatedAt: t0 + 5000,
      expectedAgentType: 'codex-sdk',
    }]);
    expect(lateMainTs?.size).toBe(0);
    expect(lateMainTyped?.size).toBe(0);

    const lateSubsTs = await updateSubSessionsQuotaBatch(db, SRC_ID, [
      {
        key: 'sub-sw-1',
        quotaLabel: '7d 12%',
        quotaUsageLabel: null,
        quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
        quotaUpdatedAt: t0 - 1000,
      },
      {
        key: 'sub-sw-2',
        quotaLabel: '7d 12%',
        quotaUsageLabel: null,
        quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
        quotaUpdatedAt: t0 - 1000,
      },
    ]);
    const lateSubsTyped = await updateSubSessionsQuotaBatch(db, SRC_ID, [
      {
        key: 'sub-sw-1',
        quotaLabel: '7d 12%',
        quotaUsageLabel: null,
        quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
        quotaUpdatedAt: t0 + 5000,
        expectedAgentType: 'codex-sdk',
      },
      {
        key: 'sub-sw-2',
        quotaLabel: '7d 12%',
        quotaUsageLabel: null,
        quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
        quotaUpdatedAt: t0 + 5000,
        expectedAgentType: 'codex-sdk',
      },
    ]);
    expect(lateSubsTs?.size).toBe(0);
    expect(lateSubsTyped?.size).toBe(0);

    // Legitimate new-provider writes + boundary-emoji Unicode JSONB commit cleanly!
    const cleanLabel = sanitizeProviderQuotaText(`5h\u0000 9%\uD800 ${'x'.repeat(1016)}😀`)!;
    const cleanMeta = sanitizeProviderQuotaMeta({
      groups: [
        {
          id: `${'g'.repeat(63)}😀`,
          label: `Gem\u0000\uD800`,
          primary: { usedPercent: 9, windowDurationMins: 300 },
          secondary: { usedPercent: 17, windowDurationMins: 10_080 },
        },
      ],
    })!;
    const okMain = await updateSessionsQuotaBatch(db, SRC_ID, [{
      key: 'deck_switch_pg_brain',
      quotaLabel: '5h 4% · 7d 11%',
      quotaUsageLabel: null,
      quotaMeta: {
        primary: { usedPercent: 4, windowDurationMins: 300 },
        secondary: { usedPercent: 11, windowDurationMins: 10_080 },
      },
      quotaUpdatedAt: t0 + 6000,
      expectedAgentType: 'claude-code-sdk',
    }]);
    const okSubs = await updateSubSessionsQuotaBatch(db, SRC_ID, [
      {
        key: 'sub-sw-2',
        quotaLabel: cleanLabel,
        quotaUsageLabel: null,
        quotaMeta: cleanMeta,
        quotaUpdatedAt: t0 + 6000,
        expectedAgentType: 'agy-sdk',
      },
    ]);
    expect(okMain?.has('deck_switch_pg_brain')).toBe(true);
    expect(okSubs?.has('sub-sw-2')).toBe(true);

    // Seed TGT_ID peer row and verify cross-pod GET /api/collab/targets reads PG directly (zero WsBridge instances)
    await upsertDbSession(db, 't-main', TGT_ID, 'deck_switch_pg_brain', 'pgproj', 'brain', 'codex-sdk', '/Users/mini/pgproj', 'idle');
    await updateSessionsQuotaBatch(db, TGT_ID, [{
      key: 'deck_switch_pg_brain',
      quotaLabel: '7d 3.5%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 3.5, windowDurationMins: 10_080 } },
      quotaUpdatedAt: t0 + 7000,
      expectedAgentType: 'codex-sdk',
    }]);

    WsBridge.disposeAll();
    const app = buildApp(buildEnv());
    const res = await app.request('/api/collab/targets?callerProject=pgproj', {
      headers: {
        Authorization: `Bearer ${SRC_TOK}`,
        [SERVER_ID_HEADER]: SRC_ID,
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      selfServer: { quotaSummary: { providers: Array<Record<string, unknown>> } };
      servers: Array<{ serverId: string; quotaSummary: { providers: Array<Record<string, unknown>> } }>;
    };
    expect(body.selfServer.quotaSummary.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agentType: 'claude-code-sdk', fiveHourUsedPercent: 4, sevenDayUsedPercent: 11 }),
        expect.objectContaining({ agentType: 'agy-sdk', groupId: 'g'.repeat(63), sevenDayUsedPercent: 17 }),
      ]),
    );
    expect(body.servers.find((s) => s.serverId === TGT_ID)?.quotaSummary.providers).toEqual([
      expect.objectContaining({ agentType: 'codex-sdk', sevenDayUsedPercent: 3.5 }),
    ]);
  }, 30_000);

  it('blocks in-flight WsBridge old-provider SQL writes (main, sub single, sub batch) released after provider switch while letting new provider commit and preserving legacy daemon type', async () => {
    await upsertDbSession(db, 's-flight-main', SRC_ID, 'deck_flight_pg_brain', 'pgflight', 'brain', 'codex-sdk', '/tmp/pgflight', 'idle');
    await upsertSubSessionWithResult(db, 'sub-fl-1', SRC_ID, 'codex-sdk', null, '/tmp/pgflight', 'CxFl1', null, null, 'deck_flight_pg_brain');
    await createSubSessionsBatch(db, [{
      id: 'sub-fl-2',
      serverId: SRC_ID,
      type: 'codex-sdk',
      shellBin: null,
      cwd: '/tmp/pgflight',
      label: 'CxFl2',
      ccSessionId: null,
      parentSession: 'deck_flight_pg_brain',
    }]);

    // Proxy DB to pause the next UPDATE sessions AS t and UPDATE sub_sessions AS t calls
    let holdSessionsUpdate = false;
    let holdSubSingleUpdate = false;
    let holdSubBatchUpdate = false;
    let releaseSessionsUpdate: (() => void) | null = null;
    let releaseSubSingleUpdate: (() => void) | null = null;
    let releaseSubBatchUpdate: (() => void) | null = null;

    const interceptQuotaQuery = async <T = unknown>(target: Database, sql: string, params: unknown[] = []): Promise<T[]> => {
      const isSessionsQuotaSql = sql.startsWith('UPDATE sessions AS t')
        || sql.startsWith('SELECT name AS entity_key, quota_meta');
      const isSubSessionsQuotaSql = sql.startsWith('UPDATE sub_sessions AS t')
        || sql.startsWith('SELECT id AS entity_key, quota_meta');
      if (holdSessionsUpdate && isSessionsQuotaSql) {
        holdSessionsUpdate = false;
        await new Promise<void>((resolveHold) => {
          releaseSessionsUpdate = resolveHold;
        });
      } else if (holdSubSingleUpdate && isSubSessionsQuotaSql) {
        holdSubSingleUpdate = false;
        await new Promise<void>((resolveHold) => {
          releaseSubSingleUpdate = resolveHold;
        });
      } else if (holdSubBatchUpdate && isSubSessionsQuotaSql) {
        holdSubBatchUpdate = false;
        await new Promise<void>((resolveHold) => {
          releaseSubBatchUpdate = resolveHold;
        });
      }
      return target.query<T>(sql, params);
    };
    const wrapGatedDb = (target: Database): Database => ({
      exec: (sql) => target.exec(sql),
      execute: (sql, params) => target.execute(sql, params),
      queryOne: (sql, params) => target.queryOne(sql, params),
      transaction: (fn, options) => target.transaction((tx) => fn(wrapGatedDb(tx)), options),
      withConnection: (fn, options) => target.withConnection((conn) => fn(wrapGatedDb(conn)), options),
      close: () => target.close(),
      query: <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => interceptQuotaQuery<T>(target, sql, params),
    } as Database);
    const gatedDb: Database = wrapGatedDb(db);

    const conn = await attachMockDaemon(SRC_ID, SRC_TOK, gatedDb);

    // Seed initial codex-sdk quota via legacy/confirmed frames (establish agentType), then hold next in-flight writes
    holdSessionsUpdate = true;
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_flight_pg_brain',
        state: 'idle',
        project: 'pgflight',
        agentType: 'codex-sdk',
        quotaLabel: '7d 81%',
        quotaMeta: { primary: { usedPercent: 81, windowDurationMins: 10_080 } },
      }],
    });
    await waitFor(async () => Boolean(releaseSessionsUpdate));

    holdSubSingleUpdate = true;
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-fl-1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_flight_pg_brain',
      cwd: '/tmp/pgflight',
      quotaLabel: '7d 82%',
      quotaMeta: { primary: { usedPercent: 82, windowDurationMins: 10_080 } },
    });
    await waitFor(async () => Boolean(releaseSubSingleUpdate));

    holdSubBatchUpdate = true;
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [{
        id: 'sub-fl-2',
        sessionType: 'codex-sdk',
        parentSession: 'deck_flight_pg_brain',
        cwd: '/tmp/pgflight',
        quotaLabel: '7d 83%',
        quotaMeta: { primary: { usedPercent: 83, windowDurationMins: 10_080 } },
      }],
    });
    await waitFor(async () => Boolean(releaseSubBatchUpdate));

    // Switch ALL THREE providers directly in PG while the codex-sdk quota SQL statements are halted in flight
    await upsertDbSession(db, 's-flight-main', SRC_ID, 'deck_flight_pg_brain', 'pgflight', 'brain', 'claude-code-sdk', '/tmp/pgflight', 'idle');
    await updateSubSession(db, 'sub-fl-1', SRC_ID, { type: 'claude-code-sdk' });
    await createSubSessionsBatch(db, [{
      id: 'sub-fl-2',
      serverId: SRC_ID,
      type: 'agy-sdk',
      shellBin: null,
      cwd: '/tmp/pgflight',
      label: 'CxFl2',
      ccSessionId: null,
      parentSession: 'deck_flight_pg_brain',
    }]);

    // Release halted old-provider writes -> atomic expected_agent_type check rejects ALL 3!
    releaseSessionsUpdate!();
    releaseSubSingleUpdate!();
    releaseSubBatchUpdate!();
    await new Promise((r) => setTimeout(r, 60));

    expect((await getDbSessionByName(db, SRC_ID, 'deck_flight_pg_brain'))?.quota_label).toBeNull();
    expect((await getSubSessionById(db, 'sub-fl-1', SRC_ID))?.quota_label).toBeNull();
    expect((await getSubSessionById(db, 'sub-fl-2', SRC_ID))?.quota_label).toBeNull();

    // New provider frames succeed immediately on all 3 (and a follow-up legacy frame omitting agentType keeps confirmed claude-code-sdk)
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_flight_pg_brain',
        state: 'idle',
        project: 'pgflight',
        agentType: 'claude-code-sdk',
        quotaLabel: '5h 3% · 7d 7%',
        quotaMeta: {
          primary: { usedPercent: 3, windowDurationMins: 300 },
          secondary: { usedPercent: 7, windowDurationMins: 10_080 },
        },
      }],
    });
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-fl-1',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_flight_pg_brain',
      cwd: '/tmp/pgflight',
      quotaLabel: '5h 5% · 7d 9%',
      quotaMeta: {
        primary: { usedPercent: 5, windowDurationMins: 300 },
        secondary: { usedPercent: 9, windowDurationMins: 10_080 },
      },
    });
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [{
        id: 'sub-fl-2',
        sessionType: 'agy-sdk',
        parentSession: 'deck_flight_pg_brain',
        cwd: '/tmp/pgflight',
        quotaLabel: 'Gemini 5h 2% · 7d 6%',
        quotaMeta: {
          groups: [{
            id: 'gemini',
            label: 'Gemini',
            primary: { usedPercent: 2, windowDurationMins: 300 },
            secondary: { usedPercent: 6, windowDurationMins: 10_080 },
          }],
        },
      }],
    });

    await waitFor(async () => (await getDbSessionByName(db, SRC_ID, 'deck_flight_pg_brain'))?.quota_label === '5h 3% · 7d 7%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-fl-1', SRC_ID))?.quota_label === '5h 5% · 7d 9%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-fl-2', SRC_ID))?.quota_label === 'Gemini 5h 2% · 7d 6%');

    // Old daemon partial/legacy frame omitting agentType keeps confirmed claude-code-sdk rather than misclassifying
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_flight_pg_brain',
        state: 'idle',
        project: 'pgflight',
        quotaLabel: '5h 4% · 7d 8%',
        quotaMeta: {
          primary: { usedPercent: 4, windowDurationMins: 300 },
          secondary: { usedPercent: 8, windowDurationMins: 10_080 },
        },
      }],
    });
    await waitFor(async () => (await getDbSessionByName(db, SRC_ID, 'deck_flight_pg_brain'))?.quota_label === '5h 4% · 7d 8%');
  }, 30_000);

  it('commits new provider quota immediately on single-frame subsession.sync and subsession.sync.batch provider switch (including reopened rows)', async () => {
    await upsertDbSession(db, 's-1frame-main', SRC_ID, 'deck_1frame_pg_brain', 'pg1frame', 'brain', 'codex-sdk', '/tmp/pg1frame', 'idle');
    const conn = await attachMockDaemon(SRC_ID, SRC_TOK);

    // 1. Seed Codex 22% on single, batch, and soon-to-be-closed sub-sessions
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-1f-single',
      sessionType: 'codex-sdk',
      parentSession: 'deck_1frame_pg_brain',
      cwd: '/tmp/pg1frame',
      quotaLabel: '7d 22%',
      quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
    });
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'sub-1f-batch',
          sessionType: 'codex-sdk',
          parentSession: 'deck_1frame_pg_brain',
          cwd: '/tmp/pg1frame',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-1f-reopen',
          sessionType: 'codex-sdk',
          parentSession: 'deck_1frame_pg_brain',
          cwd: '/tmp/pg1frame',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
      ],
    });
    await waitFor(async () => (await getSubSessionById(db, 'sub-1f-single', SRC_ID))?.quota_label === '7d 22%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-1f-batch', SRC_ID))?.quota_label === '7d 22%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-1f-reopen', SRC_ID))?.quota_label === '7d 22%');

    // Close sub-1f-reopen cleanly first
    conn.emitRaw({ type: 'subsession.close', id: 'sub-1f-reopen' });
    await waitFor(async () => (await getSubSessionById(db, 'sub-1f-reopen', SRC_ID))?.closed_at != null);

    // Wait 15ms just like the real-world arrival timing, then send ONE frame switching provider + carrying new quota!
    await new Promise((r) => setTimeout(r, 15));
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-1f-single',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_1frame_pg_brain',
      cwd: '/tmp/pg1frame',
      quotaLabel: '5h 4% · 7d 9%',
      quotaMeta: {
        primary: { usedPercent: 4, windowDurationMins: 300 },
        secondary: { usedPercent: 9, windowDurationMins: 10_080 },
      },
    });
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'sub-1f-batch',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_1frame_pg_brain',
          cwd: '/tmp/pg1frame',
          quotaLabel: '5h 4% · 7d 9%',
          quotaMeta: {
            primary: { usedPercent: 4, windowDurationMins: 300 },
            secondary: { usedPercent: 9, windowDurationMins: 10_080 },
          },
        },
        {
          id: 'sub-1f-reopen',
          sessionType: 'codex-sdk',
          parentSession: 'deck_1frame_pg_brain',
          cwd: '/tmp/pg1frame',
          quotaLabel: '7d 13%',
          quotaMeta: { primary: { usedPercent: 13, windowDurationMins: 10_080 } },
        },
      ],
    });

    // Must become visible on THAT SINGLE FRAME (no second frame needed!)
    await waitFor(async () => {
      const r = await getSubSessionById(db, 'sub-1f-single', SRC_ID);
      return r?.type === 'claude-code-sdk' && r.quota_label === '5h 4% · 7d 9%';
    });
    await waitFor(async () => {
      const r = await getSubSessionById(db, 'sub-1f-batch', SRC_ID);
      return r?.type === 'claude-code-sdk' && r.quota_label === '5h 4% · 7d 9%';
    });
    await waitFor(async () => {
      const r = await getSubSessionById(db, 'sub-1f-reopen', SRC_ID);
      return r?.closed_at == null && r?.quota_label === '7d 13%';
    });

    // Earlier delayed codex write must still be rejected
    const subRow = await getSubSessionById(db, 'sub-1f-single', SRC_ID);
    const staleOld = await updateSubSessionsQuotaBatch(db, SRC_ID, [{
      key: 'sub-1f-single',
      quotaLabel: '7d 99%',
      quotaUsageLabel: null,
      quotaMeta: { primary: { usedPercent: 99, windowDurationMins: 10_080 } },
      quotaUpdatedAt: Number(subRow!.quota_updated_at) - 1000,
      expectedAgentType: 'codex-sdk',
    }]);
    expect(staleOld?.size).toBe(0);
    expect((await getSubSessionById(db, 'sub-1f-single', SRC_ID))?.quota_label).toBe('5h 4% · 7d 9%');
  }, 30_000);

  it('never writes new-provider quota under old main session agent_type when session_list arrives before upsertDbSession, and retries same value once PG switches', async () => {
    await upsertDbSession(db, 's-early-main', SRC_ID, 'deck_early_pg_brain', 'pgearly', 'brain', 'codex-sdk', '/tmp/pgearly', 'idle');
    const conn = await attachMockDaemon(SRC_ID, SRC_TOK);

    // 1. Seed Codex 22%
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_early_pg_brain',
        state: 'idle',
        project: 'pgearly',
        agentType: 'codex-sdk',
        quotaLabel: '7d 22%',
        quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
      }],
    });
    await waitFor(async () => (await getDbSessionByName(db, SRC_ID, 'deck_early_pg_brain'))?.quota_label === '7d 22%');

    // 2. session_list reports claude-code-sdk 9% BEFORE upsertDbSession switches PG sessions.agent_type
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_early_pg_brain',
        state: 'idle',
        project: 'pgearly',
        agentType: 'claude-code-sdk',
        quotaLabel: '5h 4% · 7d 9%',
        quotaMeta: {
          primary: { usedPercent: 4, windowDurationMins: 300 },
          secondary: { usedPercent: 9, windowDurationMins: 10_080 },
        },
      }],
    });
    // Old codex-sdk quota is cleared to NULL, and Claude 9% is NEVER written under agent_type='codex-sdk'!
    await waitFor(async () => {
      const r = await getDbSessionByName(db, SRC_ID, 'deck_early_pg_brain');
      return r?.agent_type === 'codex-sdk' && r.quota_label === null;
    });
    await new Promise((r) => setTimeout(r, 40));
    const midRow = await getDbSessionByName(db, SRC_ID, 'deck_early_pg_brain');
    expect(midRow?.agent_type).toBe('codex-sdk');
    expect(midRow?.quota_label).toBeNull();

    // 3. Now PG updates agent_type -> claude-code-sdk, and daemon sends the EXACT SAME quota frame again
    await upsertDbSession(db, 's-early-main', SRC_ID, 'deck_early_pg_brain', 'pgearly', 'brain', 'claude-code-sdk', '/tmp/pgearly', 'idle');
    conn.emitRaw({
      type: 'session_list',
      sessions: [{
        name: 'deck_early_pg_brain',
        state: 'idle',
        project: 'pgearly',
        agentType: 'claude-code-sdk',
        quotaLabel: '5h 4% · 7d 9%',
        quotaMeta: {
          primary: { usedPercent: 4, windowDurationMins: 300 },
          secondary: { usedPercent: 9, windowDurationMins: 10_080 },
        },
      }],
    });
    await waitFor(async () => {
      const r = await getDbSessionByName(db, SRC_ID, 'deck_early_pg_brain');
      return r?.agent_type === 'claude-code-sdk' && r.quota_label === '5h 4% · 7d 9%';
    });
  }, 30_000);

  it('preserves latest quota when two switch frames overlap behind a 25ms queued task and throttles repeat identical post-switch subsession syncs', async () => {
    await upsertDbSession(db, 's-overlap-main', SRC_ID, 'deck_overlap_pg_brain', 'pgoverlap', 'brain', 'codex-sdk', '/tmp/pgoverlap', 'idle');

    let stallNextSubInsertMs = 0;
    let subQuotaUpdateCount = 0;
    const wrapCountedDb = (target: Database): Database => ({
      exec: (sql) => target.exec(sql),
      execute: (sql, params) => target.execute(sql, params),
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
        if (stallNextSubInsertMs > 0 && sql.includes('INSERT INTO sub_sessions')) {
          const delay = stallNextSubInsertMs;
          stallNextSubInsertMs = 0;
          await new Promise((r) => setTimeout(r, delay));
        }
        return target.queryOne<T>(sql, params);
      },
      transaction: (fn, options) => target.transaction((tx) => fn(wrapCountedDb(tx)), options),
      withConnection: (fn, options) => target.withConnection((conn) => fn(wrapCountedDb(conn)), options),
      close: () => target.close(),
      query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (stallNextSubInsertMs > 0 && sql.includes('INSERT INTO sub_sessions')) {
          const delay = stallNextSubInsertMs;
          stallNextSubInsertMs = 0;
          await new Promise((r) => setTimeout(r, delay));
        }
        if (sql.startsWith('UPDATE sub_sessions AS t')) {
          subQuotaUpdateCount += 1;
        }
        return target.query<T>(sql, params);
      },
    } as Database);
    const countedDb: Database = wrapCountedDb(db);

    const conn = await attachMockDaemon(SRC_ID, SRC_TOK, countedDb);

    // 1. Seed initial Codex 22% across single-identical, single-changing, batch-identical, and batch-changing rows
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'sub-ov-s-same',
          sessionType: 'codex-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-ov-s-chg',
          sessionType: 'codex-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-ov-b-same',
          sessionType: 'codex-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-ov-b-chg',
          sessionType: 'codex-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
      ],
    });
    await waitFor(async () => (await getSubSessionById(db, 'sub-ov-b-chg', SRC_ID))?.quota_label === '7d 22%');

    // 2. Occupy the same-key serialized queue for 25ms, then queue two overlapping switch frames immediately
    stallNextSubInsertMs = 25;
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-same',
      sessionType: 'codex-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '7d 22%',
      quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
    });
    // Two identical Claude 9% switch frames behind the 25ms occupied queue
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-same',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '5h 4% · 7d 9%',
      quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
    });
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-same',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '5h 4% · 7d 9%',
      quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
    });

    // Single changing: 25ms preceding queue -> 9% then 15%
    stallNextSubInsertMs = 25;
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-chg',
      sessionType: 'codex-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '7d 22%',
      quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
    });
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-chg',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '5h 4% · 7d 9%',
      quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
    });
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-chg',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '5h 6% · 7d 15%',
      quotaMeta: { primary: { usedPercent: 6, windowDurationMins: 300 }, secondary: { usedPercent: 15, windowDurationMins: 10_080 } },
    });

    // Batch 25ms preceding queue -> two identical (9%, 9%) and two changing (9% -> 15%)
    stallNextSubInsertMs = 25;
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'sub-ov-b-same',
          sessionType: 'codex-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-ov-b-chg',
          sessionType: 'codex-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '7d 22%',
          quotaMeta: { primary: { usedPercent: 22, windowDurationMins: 10_080 } },
        },
      ],
    });
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'sub-ov-b-same',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '5h 4% · 7d 9%',
          quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-ov-b-chg',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '5h 4% · 7d 9%',
          quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
        },
      ],
    });
    conn.emitRaw({
      type: 'subsession.sync.batch',
      items: [
        {
          id: 'sub-ov-b-same',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '5h 4% · 7d 9%',
          quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
        },
        {
          id: 'sub-ov-b-chg',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '5h 6% · 7d 15%',
          quotaMeta: { primary: { usedPercent: 6, windowDurationMins: 300 }, secondary: { usedPercent: 15, windowDurationMins: 10_080 } },
        },
      ],
    });

    await waitFor(async () => (await getSubSessionById(db, 'sub-ov-s-same', SRC_ID))?.quota_label === '5h 4% · 7d 9%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-ov-s-chg', SRC_ID))?.quota_label === '5h 6% · 7d 15%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-ov-b-same', SRC_ID))?.quota_label === '5h 4% · 7d 9%');
    await waitFor(async () => (await getSubSessionById(db, 'sub-ov-b-chg', SRC_ID))?.quota_label === '5h 6% · 7d 15%');

    // Let any trailing queued workers drain cleanly, then snapshot DB write counter & timestamps
    await new Promise((r) => setTimeout(r, 80));
    const writesAfterDrain = subQuotaUpdateCount;
    const tsSingleBeforeRepeat = (await getSubSessionById(db, 'sub-ov-s-same', SRC_ID))!.quota_updated_at;
    const tsBatchBeforeRepeat = (await getSubSessionById(db, 'sub-ov-b-same', SRC_ID))!.quota_updated_at;

    // 3. Repeat identical post-switch frames 3x within 5 min -> ZERO additional quota SQL writes!
    for (let r = 0; r < 3; r += 1) {
      conn.emitRaw({
        type: 'subsession.sync',
        id: 'sub-ov-s-same',
        sessionType: 'claude-code-sdk',
        parentSession: 'deck_overlap_pg_brain',
        cwd: '/tmp/pgoverlap',
        quotaLabel: '5h 4% · 7d 9%',
        quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
      });
      conn.emitRaw({
        type: 'subsession.sync.batch',
        items: [{
          id: 'sub-ov-b-same',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_overlap_pg_brain',
          cwd: '/tmp/pgoverlap',
          quotaLabel: '5h 4% · 7d 9%',
          quotaMeta: { primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 9, windowDurationMins: 10_080 } },
        }],
      });
    }
    await new Promise((r) => setTimeout(r, 80));
    expect(subQuotaUpdateCount).toBe(writesAfterDrain);
    expect((await getSubSessionById(db, 'sub-ov-s-same', SRC_ID))!.quota_updated_at).toBe(tsSingleBeforeRepeat);
    expect((await getSubSessionById(db, 'sub-ov-b-same', SRC_ID))!.quota_updated_at).toBe(tsBatchBeforeRepeat);

    // 4. Changed value after repeats still writes immediately
    conn.emitRaw({
      type: 'subsession.sync',
      id: 'sub-ov-s-same',
      sessionType: 'claude-code-sdk',
      parentSession: 'deck_overlap_pg_brain',
      cwd: '/tmp/pgoverlap',
      quotaLabel: '5h 7% · 7d 18%',
      quotaMeta: { primary: { usedPercent: 7, windowDurationMins: 300 }, secondary: { usedPercent: 18, windowDurationMins: 10_080 } },
    });
    await waitFor(async () => (await getSubSessionById(db, 'sub-ov-s-same', SRC_ID))?.quota_label === '5h 7% · 7d 18%');
    expect(subQuotaUpdateCount).toBe(writesAfterDrain + 1);
  }, 30_000);

  it('commits same-millisecond provider switch quota for main and sub sessions while preserving stale, old-provider, and cold-clear guards', async () => {
    const pinnedInit = Date.now() + 50_000;
    const pinnedSwitch = pinnedInit + 1000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(pinnedInit);
    try {
      await upsertDbSession(db, 's-samems-main', SRC_ID, 'deck_samems_pg_brain', 'pgsamems', 'brain', 'codex-sdk', '/tmp/pgsamems', 'idle');
      await upsertSubSessionWithResult(db, 'sub-samems-1', SRC_ID, 'codex-sdk', null, '/tmp/pgsamems', 'SameMs1', null, null, 'deck_samems_pg_brain');
      await createSubSessionsBatch(db, [
        {
          id: 'sub-samems-2',
          serverId: SRC_ID,
          type: 'codex-sdk',
          shellBin: null,
          cwd: '/tmp/pgsamems',
          label: 'SameMs2',
          ccSessionId: null,
          parentSession: 'deck_samems_pg_brain',
        },
        {
          id: 'sub-samems-3',
          serverId: SRC_ID,
          type: 'codex-sdk',
          shellBin: null,
          cwd: '/tmp/pgsamems',
          label: 'SameMs3',
          ccSessionId: null,
          parentSession: 'deck_samems_pg_brain',
        },
      ]);

      const conn = await attachMockDaemon(SRC_ID, SRC_TOK);

      // 1. Seed initial codex-sdk quota at pinnedInit.
      conn.emitRaw({
        type: 'session_list',
        sessions: [{
          name: 'deck_samems_pg_brain',
          state: 'idle',
          project: 'pgsamems',
          agentType: 'codex-sdk',
          quotaLabel: '7d 21%',
          quotaMeta: { primary: { usedPercent: 21, windowDurationMins: 10_080 } },
        }],
      });
      await waitFor(async () => (await getDbSessionByName(db, SRC_ID, 'deck_samems_pg_brain'))?.quota_label === '7d 21%');

      await updateSubSessionsQuotaBatch(db, SRC_ID, [
        {
          key: 'sub-samems-1',
          quotaLabel: '7d 15%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 15, windowDurationMins: 10_080 } },
          quotaUpdatedAt: pinnedInit,
          expectedAgentType: 'codex-sdk',
        },
        {
          key: 'sub-samems-2',
          quotaLabel: '7d 16%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 16, windowDurationMins: 10_080 } },
          quotaUpdatedAt: pinnedInit,
          expectedAgentType: 'codex-sdk',
        },
        {
          key: 'sub-samems-3',
          quotaLabel: '7d 17%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 17, windowDurationMins: 10_080 } },
          quotaUpdatedAt: pinnedInit,
          expectedAgentType: 'codex-sdk',
        },
      ]);

      // 2. Pin Date.now to the exact switch millisecond `pinnedSwitch` across upsertDbSession + session_list + sub-session updates.
      dateSpy.mockReturnValue(pinnedSwitch);

      await upsertDbSession(db, 's-samems-main', SRC_ID, 'deck_samems_pg_brain', 'pgsamems', 'brain', 'claude-code-sdk', '/tmp/pgsamems', 'idle');
      const mainSwitched = await getDbSessionByName(db, SRC_ID, 'deck_samems_pg_brain');
      expect(mainSwitched?.quota_label).toBeNull();
      expect(mainSwitched?.quota_updated_at).toBe(pinnedSwitch);
      expect(mainSwitched?.updated_at).toBeGreaterThanOrEqual(pinnedSwitch);

      conn.emitRaw({
        type: 'session_list',
        sessions: [{
          name: 'deck_samems_pg_brain',
          state: 'idle',
          project: 'pgsamems',
          agentType: 'claude-code-sdk',
          quotaLabel: '5h 4% · 7d 9%',
          quotaMeta: {
            primary: { usedPercent: 4, windowDurationMins: 300 },
            secondary: { usedPercent: 9, windowDurationMins: 10_080 },
          },
        }],
      });
      // waitFor polls with real setTimeout; wait up to ~3s even while Date.now is pinned.
      let committedMain = null;
      for (let i = 0; i < 60; i++) {
        const row = await getDbSessionByName(db, SRC_ID, 'deck_samems_pg_brain');
        if (row?.agent_type === 'claude-code-sdk' && row.quota_label === '5h 4% · 7d 9%') {
          committedMain = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(committedMain?.quota_label).toBe('5h 4% · 7d 9%');
      expect(committedMain?.quota_updated_at).toBe(pinnedSwitch + 1);

      // Direct writes at T - 1, T, and T + 1 (now matching T + 1 watermark) and old-provider writes (T and T + 5000) must all be rejected in separate calls.
      expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_samems_pg_brain',
        quotaLabel: '5h 91%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch - 1,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_samems_pg_brain',
        quotaLabel: '5h 92%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_samems_pg_brain',
        quotaLabel: '5h 93%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch + 1,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_samems_pg_brain',
        quotaLabel: '7d 94%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch,
        expectedAgentType: 'codex-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_samems_pg_brain',
        quotaLabel: '7d 95%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch + 5000,
        expectedAgentType: 'codex-sdk',
      }])) ?? [])).toEqual([]);
      expect((await getDbSessionByName(db, SRC_ID, 'deck_samems_pg_brain'))?.quota_label).toBe('5h 4% · 7d 9%');

      // Live next session_list frame even 1ms later (pinnedSwitch + 1) allocates pinnedSwitch + 2 via committed watermark tracking and succeeds!
      dateSpy.mockReturnValue(pinnedSwitch + 1);
      conn.emitRaw({
        type: 'session_list',
        sessions: [{
          name: 'deck_samems_pg_brain',
          state: 'idle',
          project: 'pgsamems',
          agentType: 'claude-code-sdk',
          quotaLabel: '5h 6% · 7d 10%',
          quotaMeta: { primary: { usedPercent: 6, windowDurationMins: 300 } },
        }],
      });
      let nextFrameMain = null;
      for (let i = 0; i < 60; i++) {
        const row = await getDbSessionByName(db, SRC_ID, 'deck_samems_pg_brain');
        if (row?.quota_label === '5h 6% · 7d 10%') {
          nextFrameMain = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(nextFrameMain?.quota_label).toBe('5h 6% · 7d 10%');
      expect(nextFrameMain?.quota_updated_at).toBe(pinnedSwitch + 2);

      // 3. Sub-sessions: updateSubSession / createSubSessionsBatch / upsertSubSessionWithResult at exact same ms without expectedSwitchVersion,
      // plus a plain metadata update on sub-samems-1 before first quota arrives (preserving switch epoch).
      dateSpy.mockReturnValue(pinnedSwitch);
      await updateSubSession(db, 'sub-samems-1', SRC_ID, { type: 'claude-code-sdk' });
      dateSpy.mockReturnValue(pinnedSwitch + 10);
      await updateSubSession(db, 'sub-samems-1', SRC_ID, { label: 'SameMs1-Renamed' });
      dateSpy.mockReturnValue(pinnedSwitch);
      await createSubSessionsBatch(db, [{
        id: 'sub-samems-2',
        serverId: SRC_ID,
        type: 'claude-code-sdk',
        shellBin: null,
        cwd: '/tmp/pgsamems',
        label: 'SameMs2',
        ccSessionId: null,
        parentSession: 'deck_samems_pg_brain',
      }]);
      await upsertSubSessionWithResult(db, 'sub-samems-3', SRC_ID, 'qwen', null, '/tmp/pgsamems', 'SameMs3', null, null, 'deck_samems_pg_brain');

      const committedSubs = await updateSubSessionsQuotaBatch(db, SRC_ID, [
        {
          key: 'sub-samems-1',
          quotaLabel: '5h 2%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 2, windowDurationMins: 300 } },
          quotaUpdatedAt: pinnedSwitch,
          expectedAgentType: 'claude-code-sdk',
        },
        {
          key: 'sub-samems-2',
          quotaLabel: '5h 8% · 7d 12%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 8, windowDurationMins: 300 } },
          quotaUpdatedAt: pinnedSwitch,
          expectedAgentType: 'claude-code-sdk',
        },
        {
          key: 'sub-samems-3',
          quotaLabel: '5h 3%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 3, windowDurationMins: 300 } },
          quotaUpdatedAt: pinnedSwitch,
          expectedAgentType: 'qwen',
        },
      ]);
      expect(Array.from(committedSubs ?? []).sort()).toEqual(['sub-samems-1', 'sub-samems-2', 'sub-samems-3']);
      const sub1After = await getSubSessionById(db, 'sub-samems-1', SRC_ID);
      const sub2After = await getSubSessionById(db, 'sub-samems-2', SRC_ID);
      const sub3After = await getSubSessionById(db, 'sub-samems-3', SRC_ID);
      expect(sub1After?.quota_label).toBe('5h 2%');
      expect(sub1After?.quota_updated_at).toBe(pinnedSwitch + 1);
      expect(sub2After?.quota_label).toBe('5h 8% · 7d 12%');
      expect(sub2After?.quota_updated_at).toBe(pinnedSwitch + 1);
      expect(sub3After?.quota_label).toBe('5h 3%');
      expect(sub3After?.quota_updated_at).toBe(pinnedSwitch + 1);

      // Switch epoch is atomically consumed: replay at T or T+1 fails, and old provider at T / T+5000 fails.
      expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
        key: 'sub-samems-1',
        quotaLabel: '5h 90%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
        key: 'sub-samems-1',
        quotaLabel: '5h 91%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch + 1,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
        key: 'sub-samems-2',
        quotaLabel: '7d 98%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch,
        expectedAgentType: 'codex-sdk',
      }])) ?? [])).toEqual([]);
      expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
        key: 'sub-samems-2',
        quotaLabel: '7d 99%',
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedSwitch + 5000,
        expectedAgentType: 'codex-sdk',
      }])) ?? [])).toEqual([]);
      expect((await getSubSessionById(db, 'sub-samems-1', SRC_ID))?.quota_label).toBe('5h 2%');
      expect((await getSubSessionById(db, 'sub-samems-2', SRC_ID))?.quota_label).toBe('5h 8% · 7d 12%');
    } finally {
      dateSpy.mockRestore();
    }
  }, 30_000);

  it('keeps cold-start same-ms explicit clear, post-clear metadata updates, and switch-then-clear protected against T-1/T replay on both tables', async () => {
    const pinnedT = Date.now() + 90_000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(pinnedT);
    try {
      // 1. Cold-start same-ms explicit NULL clear on both sessions and sub_sessions at Date.now() = T
      await upsertDbSession(db, 's-cold-same-main', SRC_ID, 'deck_cold_same_brain', 'pgcold', 'brain', 'codex-sdk', '/tmp/pgcold', 'idle');
      await upsertSubSessionWithResult(db, 'sub-cold-same-1', SRC_ID, 'codex-sdk', null, '/tmp/pgcold', 'ColdSame1', null, null, 'deck_cold_same_brain');

      const coldClearMain = await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_cold_same_brain',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedT,
        expectedAgentType: 'codex-sdk',
      }]);
      const coldClearSub = await updateSubSessionsQuotaBatch(db, SRC_ID, [{
        key: 'sub-cold-same-1',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: pinnedT,
        expectedAgentType: 'codex-sdk',
      }]);
      expect(Array.from(coldClearMain ?? [])).toEqual(['deck_cold_same_brain']);
      expect(Array.from(coldClearSub ?? [])).toEqual(['sub-cold-same-1']);

      // Separate calls at T - 1 and T (same provider!) must update 0 rows on both tables
      for (const replayTs of [pinnedT - 1, pinnedT]) {
        expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
          key: 'deck_cold_same_brain',
          quotaLabel: '7d 81%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 81, windowDurationMins: 10_080 } },
          quotaUpdatedAt: replayTs,
          expectedAgentType: 'codex-sdk',
        }])) ?? [])).toEqual([]);
        expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
          key: 'sub-cold-same-1',
          quotaLabel: '7d 82%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 82, windowDurationMins: 10_080 } },
          quotaUpdatedAt: replayTs,
          expectedAgentType: 'codex-sdk',
        }])) ?? [])).toEqual([]);
      }

      // 2. Plain metadata updates (same provider, not reopened) bump updated_at ahead of quota_updated_at without creating switch privilege
      dateSpy.mockReturnValue(pinnedT + 50);
      await upsertDbSession(db, 's-cold-same-main', SRC_ID, 'deck_cold_same_brain', 'pgcold', 'brain', 'codex-sdk', '/tmp/pgcold-v2', 'running');
      await updateSubSession(db, 'sub-cold-same-1', SRC_ID, { label: 'ColdSame1-Updated' });
      await upsertSubSessionWithResult(db, 'sub-cold-same-1', SRC_ID, 'codex-sdk', null, '/tmp/pgcold-v2', 'ColdSame1-Updated', null, null, 'deck_cold_same_brain');
      await createSubSessionsBatch(db, [{
        id: 'sub-cold-same-1',
        serverId: SRC_ID,
        type: 'codex-sdk',
        shellBin: null,
        cwd: '/tmp/pgcold-v2',
        label: 'ColdSame1-Batch',
        ccSessionId: null,
        parentSession: 'deck_cold_same_brain',
      }]);

      for (const replayTs of [pinnedT - 1, pinnedT]) {
        expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
          key: 'deck_cold_same_brain',
          quotaLabel: '7d 83%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 83, windowDurationMins: 10_080 } },
          quotaUpdatedAt: replayTs,
          expectedAgentType: 'codex-sdk',
        }])) ?? [])).toEqual([]);
        expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
          key: 'sub-cold-same-1',
          quotaLabel: '7d 84%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 84, windowDurationMins: 10_080 } },
          quotaUpdatedAt: replayTs,
          expectedAgentType: 'codex-sdk',
        }])) ?? [])).toEqual([]);
      }
      expect((await getDbSessionByName(db, SRC_ID, 'deck_cold_same_brain'))?.quota_label).toBeNull();
      expect((await getSubSessionById(db, 'sub-cold-same-1', SRC_ID))?.quota_label).toBeNull();

      // 3. Switch provider at T_sw, then explicit NULL clear at same T_sw consumes switch epoch atomically & blocks subsequent T_sw non-null writes
      const switchTs = pinnedT + 100;
      dateSpy.mockReturnValue(switchTs);
      await upsertDbSession(db, 's-cold-same-main', SRC_ID, 'deck_cold_same_brain', 'pgcold', 'brain', 'claude-code-sdk', '/tmp/pgcold-v2', 'idle');
      await updateSubSession(db, 'sub-cold-same-1', SRC_ID, { type: 'claude-code-sdk' });

      expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
        key: 'deck_cold_same_brain',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: switchTs,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual(['deck_cold_same_brain']);
      expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
        key: 'sub-cold-same-1',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
        quotaUpdatedAt: switchTs,
        expectedAgentType: 'claude-code-sdk',
      }])) ?? [])).toEqual(['sub-cold-same-1']);

      // Now both same-ms T_sw non-null writes and old-provider (T_sw / T_sw + 5000) writes must be rejected
      for (const [ts, agent] of [[switchTs, 'claude-code-sdk'], [switchTs, 'codex-sdk'], [switchTs + 5000, 'codex-sdk']] as const) {
        expect(Array.from((await updateSessionsQuotaBatch(db, SRC_ID, [{
          key: 'deck_cold_same_brain',
          quotaLabel: '5h 77%',
          quotaUsageLabel: null,
          quotaMeta: null,
          quotaUpdatedAt: ts,
          expectedAgentType: agent,
        }])) ?? [])).toEqual([]);
        expect(Array.from((await updateSubSessionsQuotaBatch(db, SRC_ID, [{
          key: 'sub-cold-same-1',
          quotaLabel: '5h 78%',
          quotaUsageLabel: null,
          quotaMeta: null,
          quotaUpdatedAt: ts,
          expectedAgentType: agent,
        }])) ?? [])).toEqual([]);
      }
      expect((await getDbSessionByName(db, SRC_ID, 'deck_cold_same_brain'))?.quota_label).toBeNull();
      expect((await getSubSessionById(db, 'sub-cold-same-1', SRC_ID))?.quota_label).toBeNull();
    } finally {
      dateSpy.mockRestore();
    }
  }, 30_000);

  it('consumes quota_switch_version atomically when subsession.sync and subsession.sync.batch switch provider with explicit null quota and blocks same-T replay', async () => {
    const tInit = Date.now() + 120_000;
    const tSwitch = tInit + 500;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(tInit);
    try {
      await upsertDbSession(db, 's-swclr-main', SRC_ID, 'deck_swclr_pg_brain', 'pgswclr', 'brain', 'codex-sdk', '/tmp/pgswclr', 'idle');
      await upsertSubSessionWithResult(db, 'sub-swclr-single', SRC_ID, 'codex-sdk', null, '/tmp/pgswclr', 'SwClrSingle', null, null, 'deck_swclr_pg_brain');
      await createSubSessionsBatch(db, [{
        id: 'sub-swclr-batch',
        serverId: SRC_ID,
        type: 'codex-sdk',
        shellBin: null,
        cwd: '/tmp/pgswclr',
        label: 'SwClrBatch',
        ccSessionId: null,
        parentSession: 'deck_swclr_pg_brain',
      }]);

      const conn = await attachMockDaemon(SRC_ID, SRC_TOK);
      await updateSubSessionsQuotaBatch(db, SRC_ID, [
        {
          key: 'sub-swclr-single',
          quotaLabel: '7d 19%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 19, windowDurationMins: 10_080 } },
          quotaUpdatedAt: tInit,
          expectedAgentType: 'codex-sdk',
        },
        {
          key: 'sub-swclr-batch',
          quotaLabel: '7d 29%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 29, windowDurationMins: 10_080 } },
          quotaUpdatedAt: tInit,
          expectedAgentType: 'codex-sdk',
        },
      ]);

      // Fix Date.now() = tSwitch and send BOTH subsession.sync and subsession.sync.batch switching to claude-code-sdk with explicit NULL quota fields.
      dateSpy.mockReturnValue(tSwitch);
      conn.emitRaw({
        type: 'subsession.sync',
        id: 'sub-swclr-single',
        sessionType: 'claude-code-sdk',
        parentSession: 'deck_swclr_pg_brain',
        cwd: '/tmp/pgswclr',
        quotaLabel: null,
        quotaUsageLabel: null,
        quotaMeta: null,
      });
      conn.emitRaw({
        type: 'subsession.sync.batch',
        items: [{
          id: 'sub-swclr-batch',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_swclr_pg_brain',
          cwd: '/tmp/pgswclr',
          quotaLabel: null,
          quotaUsageLabel: null,
          quotaMeta: null,
        }],
      });

      let clearedSingle = null;
      let clearedBatch = null;
      for (let i = 0; i < 60; i++) {
        const [r1, r2] = await Promise.all([
          getSubSessionById(db, 'sub-swclr-single', SRC_ID),
          getSubSessionById(db, 'sub-swclr-batch', SRC_ID),
        ]);
        if (
          r1?.type === 'claude-code-sdk' && r1.quota_label === null && Number(r1.quota_updated_at) === tSwitch + 1 && r1.quota_switch_version == null
          && r2?.type === 'claude-code-sdk' && r2.quota_label === null && Number(r2.quota_updated_at) === tSwitch + 1 && r2.quota_switch_version == null
        ) {
          clearedSingle = r1;
          clearedBatch = r2;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(clearedSingle).not.toBeNull();
      expect(clearedBatch).not.toBeNull();

      // Replaying non-null quota at exact same tSwitch (or tSwitch + 1) must update 0 rows on BOTH entries.
      for (const replayTs of [tSwitch, tSwitch + 1]) {
        const res = await updateSubSessionsQuotaBatch(db, SRC_ID, [
          {
            key: 'sub-swclr-single',
            quotaLabel: '5h 77%',
            quotaUsageLabel: null,
            quotaMeta: { primary: { usedPercent: 77, windowDurationMins: 300 } },
            quotaUpdatedAt: replayTs,
            expectedAgentType: 'claude-code-sdk',
          },
          {
            key: 'sub-swclr-batch',
            quotaLabel: '5h 78%',
            quotaUsageLabel: null,
            quotaMeta: { primary: { usedPercent: 78, windowDurationMins: 300 } },
            quotaUpdatedAt: replayTs,
            expectedAgentType: 'claude-code-sdk',
          },
        ]);
        expect(Array.from(res ?? [])).toEqual([]);
      }
      expect((await getSubSessionById(db, 'sub-swclr-single', SRC_ID))?.quota_label).toBeNull();
      expect((await getSubSessionById(db, 'sub-swclr-batch', SRC_ID))?.quota_label).toBeNull();

      // Subsequent genuine non-null updates through subsession.sync and subsession.sync.batch still allocate > tSwitch + 1 and commit cleanly.
      conn.emitRaw({
        type: 'subsession.sync',
        id: 'sub-swclr-single',
        sessionType: 'claude-code-sdk',
        parentSession: 'deck_swclr_pg_brain',
        cwd: '/tmp/pgswclr',
        quotaLabel: '5h 5% · 7d 11%',
        quotaMeta: { primary: { usedPercent: 5, windowDurationMins: 300 }, secondary: { usedPercent: 11, windowDurationMins: 10_080 } },
      });
      conn.emitRaw({
        type: 'subsession.sync.batch',
        items: [{
          id: 'sub-swclr-batch',
          sessionType: 'claude-code-sdk',
          parentSession: 'deck_swclr_pg_brain',
          cwd: '/tmp/pgswclr',
          quotaLabel: '5h 6% · 7d 12%',
          quotaMeta: { primary: { usedPercent: 6, windowDurationMins: 300 }, secondary: { usedPercent: 12, windowDurationMins: 10_080 } },
        }],
      });

      let updatedSingle = null;
      let updatedBatch = null;
      for (let i = 0; i < 60; i++) {
        const [r1, r2] = await Promise.all([
          getSubSessionById(db, 'sub-swclr-single', SRC_ID),
          getSubSessionById(db, 'sub-swclr-batch', SRC_ID),
        ]);
        if (r1?.quota_label === '5h 5% · 7d 11%' && r2?.quota_label === '5h 6% · 7d 12%') {
          updatedSingle = r1;
          updatedBatch = r2;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(updatedSingle?.quota_label).toBe('5h 5% · 7d 11%');
      expect(Number(updatedSingle?.quota_updated_at)).toBe(tSwitch + 2);
      expect(updatedBatch?.quota_label).toBe('5h 6% · 7d 12%');
      expect(Number(updatedBatch?.quota_updated_at)).toBe(tSwitch + 2);
    } finally {
      dateSpy.mockRestore();
    }
  }, 30_000);

  it('never lets non-switching subsession.sync or subsession.sync.batch inherit another writer quota_switch_version for pre-switch delayed observations', async () => {
    const tSwitch = Date.now() + 150_000;
    const tPre = tSwitch - 10;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(tPre);
    try {
      await upsertDbSession(db, 's-presw-main', SRC_ID, 'deck_presw_pg_brain', 'pgpresw', 'brain', 'codex-sdk', '/tmp/pgpresw', 'idle');
      await upsertSubSessionWithResult(db, 'sub-presw-single', SRC_ID, 'codex-sdk', null, '/tmp/pgpresw', 'PreSwSingle', null, null, 'deck_presw_pg_brain');
      await createSubSessionsBatch(db, [{
        id: 'sub-presw-batch',
        serverId: SRC_ID,
        type: 'codex-sdk',
        shellBin: null,
        cwd: '/tmp/pgpresw',
        label: 'PreSwBatch',
        ccSessionId: null,
        parentSession: 'deck_presw_pg_brain',
      }]);

      let singleArrivedResolve!: () => void;
      let batchArrivedResolve!: () => void;
      const singleArrived = new Promise<void>((resolve) => { singleArrivedResolve = resolve; });
      const batchArrived = new Promise<void>((resolve) => { batchArrivedResolve = resolve; });
      let singleGateResolve!: () => void;
      let batchGateResolve!: () => void;
      const singleGate = new Promise<void>((resolve) => { singleGateResolve = resolve; });
      const batchGate = new Promise<void>((resolve) => { batchGateResolve = resolve; });
      let gateSingleInsert = true;
      let gateBatchInsert = true;
      let subQuotaUpdates = 0;

      const wrapPreswDb = (target: Database): Database => ({
        exec: (sql) => target.exec(sql),
        execute: (sql, params) => target.execute(sql, params),
        queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
          if (gateSingleInsert && sql.includes('INSERT INTO sub_sessions')) {
            gateSingleInsert = false;
            singleArrivedResolve();
            await singleGate;
          }
          return target.queryOne<T>(sql, params);
        },
        transaction: (fn, options) => target.transaction((tx) => fn(wrapPreswDb(tx)), options),
        withConnection: (fn, options) => target.withConnection((conn) => fn(wrapPreswDb(conn)), options),
        close: () => target.close(),
        query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
          if (gateBatchInsert && sql.includes('INSERT INTO sub_sessions')) {
            gateBatchInsert = false;
            batchArrivedResolve();
            await batchGate;
          }
          if (sql.startsWith('UPDATE sub_sessions AS t')) {
            subQuotaUpdates += 1;
          }
          return target.query<T>(sql, params);
        },
      } as Database);
      const gatedDb: Database = wrapPreswDb(db);

      const conn = await attachMockDaemon(SRC_ID, SRC_TOK, gatedDb);

      // 1. Emit delayed codex-sdk quota frames captured at tPre = tSwitch - 10, paused before INSERT INTO sub_sessions.
      conn.emitRaw({
        type: 'subsession.sync',
        id: 'sub-presw-single',
        sessionType: 'codex-sdk',
        parentSession: 'deck_presw_pg_brain',
        cwd: '/tmp/pgpresw',
        quotaLabel: '7d 77%',
        quotaMeta: { primary: { usedPercent: 77, windowDurationMins: 10_080 } },
      });
      conn.emitRaw({
        type: 'subsession.sync.batch',
        items: [{
          id: 'sub-presw-batch',
          sessionType: 'codex-sdk',
          parentSession: 'deck_presw_pg_brain',
          cwd: '/tmp/pgpresw',
          quotaLabel: '7d 78%',
          quotaMeta: { primary: { usedPercent: 78, windowDurationMins: 10_080 } },
        }],
      });

      await Promise.all([singleArrived, batchArrived]);

      // 2. External writer switches codex-sdk -> claude-code-sdk at tSwitch - 5, then back to codex-sdk at tSwitch.
      dateSpy.mockReturnValue(tSwitch - 5);
      await updateSubSession(db, 'sub-presw-single', SRC_ID, { type: 'claude-code-sdk' });
      await updateSubSession(db, 'sub-presw-batch', SRC_ID, { type: 'claude-code-sdk' });
      dateSpy.mockReturnValue(tSwitch);
      await updateSubSession(db, 'sub-presw-single', SRC_ID, { type: 'codex-sdk' });
      await updateSubSession(db, 'sub-presw-batch', SRC_ID, { type: 'codex-sdk' });

      // 3. Release paused non-switching upserts; neither may inherit switch privilege nor overwrite quota or consume quota_switch_version.
      singleGateResolve();
      batchGateResolve();
      for (let i = 0; i < 60; i++) {
        if (subQuotaUpdates >= 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(subQuotaUpdates).toBeGreaterThanOrEqual(2);

      const singleMid = await getSubSessionById(db, 'sub-presw-single', SRC_ID);
      const batchMid = await getSubSessionById(db, 'sub-presw-batch', SRC_ID);
      expect(singleMid?.quota_label).toBeNull();
      expect(batchMid?.quota_label).toBeNull();
      expect(Number(singleMid?.quota_updated_at)).toBe(tSwitch);
      expect(Number(batchMid?.quota_updated_at)).toBe(tSwitch);
      expect(Number(singleMid?.quota_switch_version)).toBe(tSwitch);
      expect(Number(batchMid?.quota_switch_version)).toBe(tSwitch);

      // 4. Genuine post-switch tSwitch frames still commit cleanly and consume quota_switch_version.
      const genuine = await updateSubSessionsQuotaBatch(db, SRC_ID, [
        {
          key: 'sub-presw-single',
          quotaLabel: '7d 12%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 12, windowDurationMins: 10_080 } },
          quotaUpdatedAt: tSwitch,
          expectedAgentType: 'codex-sdk',
        },
        {
          key: 'sub-presw-batch',
          quotaLabel: '7d 13%',
          quotaUsageLabel: null,
          quotaMeta: { primary: { usedPercent: 13, windowDurationMins: 10_080 } },
          quotaUpdatedAt: tSwitch,
          expectedAgentType: 'codex-sdk',
        },
      ]);
      expect(Array.from(genuine ?? []).sort()).toEqual(['sub-presw-batch', 'sub-presw-single']);
      const singleEnd = await getSubSessionById(db, 'sub-presw-single', SRC_ID);
      const batchEnd = await getSubSessionById(db, 'sub-presw-batch', SRC_ID);
      expect(singleEnd?.quota_label).toBe('7d 12%');
      expect(batchEnd?.quota_label).toBe('7d 13%');
      expect(Number(singleEnd?.quota_updated_at)).toBe(tSwitch + 1);
      expect(Number(batchEnd?.quota_updated_at)).toBe(tSwitch + 1);
      expect(singleEnd?.quota_switch_version).toBeNull();
      expect(batchEnd?.quota_switch_version).toBeNull();
    } finally {
      dateSpy.mockRestore();
    }
  }, 30_000);
});
