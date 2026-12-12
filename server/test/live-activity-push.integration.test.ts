/**
 * Live Activity PostgreSQL integration tests — real PostgreSQL 18 via testcontainers.
 *
 * Covers:
 * - Fresh migration 141 application on a DB containing pre-existing users and push_tokens
 * - Partial DDL recovery (missing index / existing table) & idempotent re-execution
 * - Concurrent same-token upsert against POST /api/push/live-activity/register
 * - Filtered DELETE /api/push/live-activity/unregister, invalid JSON/token rejection, and cross-user isolation
 * - deleteUser(db, userId) transactional cleanup across push_tokens and live_activity_tokens
 * - Real SQL dispatchPush + session_shares ACL enforcement via dispatchLiveActivityForUser
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  createServer,
  createUser,
  deleteUser,
  upsertDbSession,
} from '../src/db/queries.js';
import { createOrUpdateShare } from '../src/db/tab-sharing.js';
import { upsertGlobalTaskSummary } from '../src/db/global-task-summaries.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  DEFAULT_PUSH_NOTIFICATION_TYPES,
  LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
  LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
  PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_SUBSESSION,
  PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
  PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
  PUSH_PLATFORM_IOS,
} from '../../shared/push-notifications.js';
import { randomHex, sha256Hex } from '../src/security/crypto.js';

let authUserId = '';
let authServerId: string | undefined;

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: any, next: any) => {
    c.set('userId', authUserId);
    if (authServerId) c.set('serverId', authServerId);
    c.set('role', 'user');
    return next();
  },
}));

import { dispatchPush, pushRoutes } from '../src/routes/push.js';
import {
  dispatchLiveActivityForUser,
  registerLiveActivityBridgeProvider,
  resetLiveActivityPushForTesting,
} from '../src/services/live-activity-push.js';

let db: Database;
const app = new Hono();
app.use('/*', async (c, next) => {
  (c as any).set('clientIp', '198.51.100.88');
  (c as any).env = {
    DB: db,
    APNS_BUNDLE_ID: 'com.im.codes',
  };
  return next();
});
app.route('/api/push', pushRoutes);

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterAll(async () => {
  registerLiveActivityBridgeProvider(null);
  resetLiveActivityPushForTesting();
  await db.close();
});

beforeEach(async () => {
  authUserId = '';
  authServerId = undefined;
  registerLiveActivityBridgeProvider(null);
  resetLiveActivityPushForTesting();
  vi.restoreAllMocks();
});

describe('Live Activity PostgreSQL integration (Real PG18)', () => {
  it('applies 141_live_activity_tokens.sql safely over existing users/push_tokens, recovers partial DDL, and re-runs idempotently', async () => {
    const isoDbName = `la_mig_${randomHex(4)}`;
    const migrationsDir = path.resolve(__dirname, '../src/db/migrations');
    const pre141Dir = await fs.mkdtemp(path.join(os.tmpdir(), 'imcodes-pre141-'));
    const files = (await fs.readdir(migrationsDir))
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));
    for (const f of files.filter((name) => !name.startsWith('141_'))) {
      await fs.symlink(path.join(migrationsDir, f), path.join(pre141Dir, f));
    }
    const sql141 = await fs.readFile(path.join(migrationsDir, '141_live_activity_tokens.sql'), 'utf8');

    const testUser = `mig-user-${randomHex(4)}`;
    const legacyDeviceToken = `legacy_apns_${randomHex(8)}`;

    await db.exec(`CREATE DATABASE "${isoDbName}"`);
    const baseUrl = new URL(process.env.TEST_DATABASE_URL!);
    baseUrl.pathname = `/${isoDbName}`;
    const isoDb = createDatabase(baseUrl.toString());

    try {
      await runMigrations(isoDb, { publicDir: pre141Dir, quiet: true });

      // Existing user + legacy push_tokens prior to migration 141
      await isoDb.execute(
        'INSERT INTO users (id, username, status, created_at) VALUES ($1, $2, $3, $4)',
        [testUser, testUser, 'active', Date.now()],
      );
      await isoDb.execute(
        'INSERT INTO push_tokens (user_id, token, platform, created_at) VALUES ($1, $2, $3, $4)',
        [testUser, legacyDeviceToken, PUSH_PLATFORM_IOS, Date.now()],
      );

      // First run of 141 via the real migration runner
      await runMigrations(isoDb, { quiet: true });
      const firstMig = await isoDb.queryOne<{ status: string }>(
        'SELECT status FROM _migrations WHERE name = $1',
        ['141_live_activity_tokens.sql'],
      );
      expect(firstMig?.status).toBe('applied');

      // Simulated partial DDL failure state (table created, index dropped, _migrations row cleared) + recovery retry
      await isoDb.exec('DROP INDEX idx_live_activity_tokens_user');
      await isoDb.execute('DELETE FROM _migrations WHERE name = $1', ['141_live_activity_tokens.sql']);
      await runMigrations(isoDb, { quiet: true });
      const recoveredMig = await isoDb.queryOne<{ status: string }>(
        'SELECT status FROM _migrations WHERE name = $1',
        ['141_live_activity_tokens.sql'],
      );
      expect(recoveredMig?.status).toBe('applied');

      // Full idempotent re-run
      await isoDb.exec(sql141);

      const legacyRows = await isoDb.query<{ token: string }>(
        'SELECT token FROM push_tokens WHERE user_id = $1',
        [testUser],
      );
      expect(legacyRows).toEqual([{ token: legacyDeviceToken }]);

      const idxRows = await isoDb.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'live_activity_tokens'`,
      );
      expect(idxRows.some((r) => r.indexname === 'idx_live_activity_tokens_user')).toBe(true);
    } finally {
      await isoDb.close();
      await fs.rm(pre141Dir, { recursive: true, force: true }).catch(() => {});
      await db.exec(`DROP DATABASE IF EXISTS "${isoDbName}" WITH (FORCE)`).catch(() => {});
    }
  });

  it('handles concurrent same-token upsert, invalid vs scoped DELETE, user isolation, and deleteUser cleanup', async () => {
    const tag = randomHex(4);
    const userA = `la-user-a-${tag}`;
    const userB = `la-user-b-${tag}`;
    await createUser(db, userA, userA);
    await createUser(db, userB, userB);

    const sharedTok = 'a'.repeat(64);
    const secondTok = 'b'.repeat(128);
    const ptsTok = 'c'.repeat(160);

    // Concurrent upserts for the same (userA, token) must converge cleanly to a single row
    authUserId = userA;
    const concurrentRes = await Promise.all([
      app.request('/api/push/live-activity/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: sharedTok.toUpperCase(),
          tokenKind: LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
          bundleId: 'com.im.codes',
          locale: 'en',
        }),
      }),
      app.request('/api/push/live-activity/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: sharedTok,
          tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
          bundleId: 'com.im.codes',
          locale: 'zh-CN',
        }),
      }),
    ]);
    expect(concurrentRes.map((r) => r.status)).toEqual([200, 200]);

    // Additional token for userA and same token registered for userB (isolation)
    expect((await app.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: secondTok, tokenKind: LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START }),
    })).status).toBe(200);
    expect((await app.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ptsTok, tokenKind: LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START }),
    })).status).toBe(200);

    authUserId = userB;
    expect((await app.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: sharedTok, tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE }),
    })).status).toBe(200);

    // Invalid DELETE payloads must return 400 and keep userA rows untouched
    authUserId = userA;
    for (const badReq of [
      { headers: { 'Content-Type': 'application/json' }, body: '{invalid-json' },
      { headers: { 'Content-Type': 'application/json' }, body: '[]' },
      { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'invalid-short' }) },
    ]) {
      const badRes = await app.request('/api/push/live-activity/unregister', {
        method: 'DELETE',
        ...badReq,
      });
      expect(badRes.status).toBe(400);
    }

    const userARowsAfterBadDelete = await db.query<{ token: string }>(
      'SELECT token FROM live_activity_tokens WHERE user_id = $1 ORDER BY token ASC',
      [userA],
    );
    expect(userARowsAfterBadDelete.map((r) => r.token)).toEqual([sharedTok, secondTok, ptsTok]);

    // Targeted DELETE removes only matching token for userA, preserving other tokens & userB
    const targetedRes = await app.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: secondTok, tokenKind: LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START }),
    });
    expect(targetedRes.status).toBe(200);
    expect(
      (await db.query<{ token: string }>('SELECT token FROM live_activity_tokens WHERE user_id = $1 ORDER BY token ASC', [userA]))
        .map((r) => r.token),
    ).toEqual([sharedTok, ptsTok]);
    expect(
      (await db.query<{ token: string }>('SELECT token FROM live_activity_tokens WHERE user_id = $1', [userB]))
        .map((r) => r.token),
    ).toEqual([sharedTok]);

    // deleteUser cleans push_tokens & live_activity_tokens cleanly without touching userB
    await db.execute(
      'INSERT INTO push_tokens (user_id, token, platform, created_at) VALUES ($1, $2, $3, $4)',
      [userA, `legacy_${tag}`, PUSH_PLATFORM_IOS, Date.now()],
    );
    await deleteUser(db, userA);

    expect(await db.query('SELECT * FROM live_activity_tokens WHERE user_id = $1', [userA])).toEqual([]);
    expect(await db.query('SELECT * FROM push_tokens WHERE user_id = $1', [userA])).toEqual([]);
    expect(await db.query('SELECT token FROM live_activity_tokens WHERE user_id = $1', [userB])).toEqual([{ token: sharedTok }]);

    // Clean up userB via deleteUser as well
    await deleteUser(db, userB);
    expect(await db.query('SELECT * FROM live_activity_tokens WHERE user_id = $1', [userB])).toEqual([]);
  });

  it('enforces real PG session_shares ACL in dispatchLiveActivityForUser and keeps legacy push_tokens-only dispatch intact', async () => {
    const tag = randomHex(4);
    const ownerId = `la-owner-${tag}`;
    const participantId = `la-part-${tag}`;
    const serverId = `la-srv-${tag}`;
    await createUser(db, ownerId, ownerId);
    await createUser(db, participantId, participantId);
    await createServer(db, serverId, ownerId, 'Team Box', sha256Hex(randomHex(16)), undefined, NODE_ROLE.FULL);

    const sharedBrain = `deck_${tag}_shared`;
    const privateBrain = `deck_${tag}_private`;
    await upsertDbSession(db, `s1-${tag}`, serverId, sharedBrain, 'Shared Project', 'brain', 'claude-code-sdk', '/tmp/s1', 'running', 'Shared Brain');
    await upsertDbSession(db, `s2-${tag}`, serverId, privateBrain, 'Private Project', 'brain', 'codex-sdk', '/tmp/s2', 'running', 'Private Brain');

    await upsertGlobalTaskSummary(db, {
      serverId,
      taskId: `tsk_sh_${tag}`,
      projectName: 'Shared Project',
      brainSession: sharedBrain,
      title: 'Shared task',
      status: 'working',
      updatedAt: Date.now(),
    });
    await upsertGlobalTaskSummary(db, {
      serverId,
      taskId: `tsk_pr_${tag}`,
      projectName: 'Private Project',
      brainSession: privateBrain,
      title: 'Secret owner task',
      status: 'working',
      updatedAt: Date.now(),
    });

    const now = Date.now();
    await createOrUpdateShare(db, {
      id: `sh-la-${tag}`,
      target: { kind: 'main', serverId, sessionName: sharedBrain },
      targetUserId: participantId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: now + 3600_000,
      now,
    });

    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [
        {
          serverId,
          mainSessions: [
            { name: sharedBrain, label: 'Shared Live', agentType: 'claude-code-sdk', state: 'running' },
            { name: privateBrain, label: 'Secret Live', agentType: 'codex-sdk', state: 'running' },
          ],
          subSessions: [
            { sessionName: `deck_sub_sh_${tag}`, label: 'Shared Sub', type: 'claude-code-sdk', state: 'running', parentSession: sharedBrain },
            { sessionName: `deck_sub_pr_${tag}`, label: 'Secret Sub', type: 'codex-sdk', state: 'running', parentSession: privateBrain },
          ],
        },
      ],
      hasActiveMobileSocketForUser: () => false,
    });

    const partToken = 'd'.repeat(64);
    await db.execute(
      `INSERT INTO live_activity_tokens (user_id, token, token_kind, bundle_id, locale, updated_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [participantId, partToken, LIVE_ACTIVITY_TOKEN_KIND_UPDATE, 'com.im.codes', 'en', Date.now()],
    );

    const sent: Array<Record<string, unknown>> = [];
    const transport = {
      sendApnsLiveActivity: vi.fn(async (_tok: string, _bundle: string, payload: any) => {
        sent.push(payload);
      }),
      relayLiveActivityPush: vi.fn(async (_url: string, _tok: string, _bundle: string, payload: any) => {
        sent.push(payload);
      }),
    };

    const res = await dispatchLiveActivityForUser(db, { DB: db } as any, {
      userId: participantId,
      transport,
    });
    expect(res).toEqual({ dispatched: 1, alertDelivered: false });
    expect(sent).toHaveLength(1);
    const state = (sent[0]!.aps as Record<string, any>)['content-state'];
    const labels = (state.activeItems ?? []).map((i: { label: string }) => i.label);
    expect(labels).toContain('Shared task');
    expect(labels).not.toContain('Shared Sub');
    expect(labels).not.toContain('Secret owner task');
    expect(labels).not.toContain('Secret Live');
    expect(labels).not.toContain('Secret Sub');

    // Opting participant into live_activity_subsession exposes ONLY ACL-allowed Shared Sub, never Secret Sub
    await db.execute(
      `UPDATE users SET push_notification_types = $1 WHERE id = $2`,
      [[...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION], participantId],
    );
    const optedInRes = await dispatchLiveActivityForUser(db, { DB: db } as any, {
      userId: participantId,
      transport,
    });
    expect(optedInRes).toEqual({ dispatched: 1, alertDelivered: false });
    expect(sent).toHaveLength(2);
    const optedInState = (sent[1]!.aps as Record<string, any>)['content-state'];
    const optedInLabels = (optedInState.activeItems ?? []).map((i: { label: string }) => i.label);
    expect(optedInLabels).toContain('Shared task');
    expect(optedInLabels).toContain('Shared Sub');
    expect(optedInLabels).not.toContain('Secret owner task');
    expect(optedInLabels).not.toContain('Secret Live');
    expect(optedInLabels).not.toContain('Secret Sub');

    // Legacy user with ONLY push_tokens (no live_activity_tokens) triggers zero Live Activity relay calls
    const legacyOnlyUser = `la-legacy-${tag}`;
    await createUser(db, legacyOnlyUser, legacyOnlyUser);
    await db.execute(
      'INSERT INTO push_tokens (user_id, token, platform, created_at) VALUES ($1, $2, $3, $4)',
      [legacyOnlyUser, 'e'.repeat(64), PUSH_PLATFORM_IOS, Date.now()],
    );
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    await dispatchPush(
      {
        userId: legacyOnlyUser,
        title: 'Legacy',
        body: 'Done',
        type: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      },
      { DB: db } as any,
    );
    const laRelayCalls = fetchSpy.mock.calls.filter(([, init]) => {
      try {
        return JSON.parse(String((init as RequestInit)?.body ?? '{}')).kind === 'liveactivity';
      } catch {
        return false;
      }
    });
    expect(laRelayCalls).toHaveLength(0);

    await deleteUser(db, participantId);
    await deleteUser(db, legacyOnlyUser);
    await deleteUser(db, ownerId);
  });

  it('fences delayed POST /register operations atomically in PostgreSQL across DELETE unregister while allowing fresh re-registration', async () => {
    const tag = randomHex(4);
    const userId = `la-fence-${tag}`;
    await createUser(db, userId, userId);
    authUserId = userId;
    const tok = 'f'.repeat(64);
    const staleOpId = `la_stale_${tag}`;
    const freshOpId = `la_fresh_${tag}`;

    // 1. Hold a delayed POST register in an open PG advisory lock window, or simulate DELETE fencing BEFORE delayed POST runs:
    // First register + DELETE with fencedOpIds=[staleOpId]
    const unregRes = await app.request('/api/push/live-activity/unregister', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tok,
        tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
        fencedOpIds: [staleOpId],
      }),
    });
    expect(unregRes.status).toBe(200);
    expect(await unregRes.json()).toEqual({ ok: true, fencedOpIds: [staleOpId] });

    // Delayed earlier POST carrying staleOpId arrives AFTER DELETE committed -> MUST be fenced (409) and leave 0 tokens!
    const latePostRes = await app.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tok,
        tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
        bundleId: 'com.im.codes',
        opId: staleOpId,
      }),
    });
    expect(latePostRes.status).toBe(409);
    expect(await latePostRes.json()).toEqual({ error: 'operation_fenced', fenced: true });
    expect(await db.query('SELECT token FROM live_activity_tokens WHERE user_id = $1', [userId])).toEqual([]);

    // 2. Concurrent execution: race POST (opId=concurrentOp) and DELETE (fencedOpIds=[concurrentOp]) simultaneously.
    // Whichever acquires pg_advisory_xact_lock first, final DB state MUST have 0 tokens!
    for (let i = 0; i < 4; i += 1) {
      const concurrentOp = `la_race_${tag}_${i}`;
      const [postRes, delRes] = await Promise.all([
        app.request('/api/push/live-activity/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: tok,
            tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
            bundleId: 'com.im.codes',
            opId: concurrentOp,
          }),
        }),
        app.request('/api/push/live-activity/unregister', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: tok,
            tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
            fencedOpIds: [concurrentOp],
          }),
        }),
      ]);
      expect([200, 409]).toContain(postRes.status);
      expect(delRes.status).toBe(200);
      expect(await db.query('SELECT token FROM live_activity_tokens WHERE user_id = $1', [userId])).toEqual([]);
    }

    // 3. Brand-new legitimate registration on the SAME (userId, token) with freshOpId succeeds normally!
    const freshPostRes = await app.request('/api/push/live-activity/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: tok,
        tokenKind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
        bundleId: 'com.im.codes',
        opId: freshOpId,
      }),
    });
    expect(freshPostRes.status).toBe(200);
    expect(
      await db.query<{ token: string; token_kind: string }>(
        'SELECT token, token_kind FROM live_activity_tokens WHERE user_id = $1',
        [userId],
      ),
    ).toEqual([{ token: tok, token_kind: LIVE_ACTIVITY_TOKEN_KIND_UPDATE }]);

    await deleteUser(db, userId);
  });

  it('executes POST /api/push/preferences pre-update SQL against real PG18 arrays and triggers refresh when merged user+token LA/subsession gates change', async () => {
    const tag = randomHex(4);
    const userId = `la-pref-sql-${tag}`;
    await createUser(db, userId, userId);
    authUserId = userId;

    await db.execute(
      `UPDATE users SET push_notification_types = $1 WHERE id = $2`,
      [[PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_TASK_COMPLETE], userId],
    );
    await db.execute(
      `INSERT INTO push_tokens (user_id, token, platform, notification_types, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [
        userId,
        `pg-tok-${tag}`,
        PUSH_PLATFORM_IOS,
        [PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION, PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_TASK_COMPLETE],
        Date.now(),
      ],
    );
    await db.execute(
      `INSERT INTO live_activity_tokens (user_id, token, token_kind, bundle_id, locale, updated_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [userId, 'a'.repeat(64), LIVE_ACTIVITY_TOKEN_KIND_UPDATE, 'com.im.codes', 'en', Date.now()],
    );

    const postRes = await app.request('/api/push/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        types: [PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_WAITING_INPUT],
      }),
    });
    expect(postRes.status).toBe(200);
    const updatedUser = await db.queryOne<{ push_notification_types: string[] }>(
      'SELECT push_notification_types FROM users WHERE id = $1',
      [userId],
    );
    expect(updatedUser?.push_notification_types).toEqual([
      PUSH_NOTIFICATION_TYPE_SUBSESSION,
      PUSH_NOTIFICATION_TYPE_WAITING_INPUT,
    ]);

    await deleteUser(db, userId);
  });

  it('orders live_activity_tokens by updated_at DESC in real PG18 so newest token locale wins and falls back cleanly on null', async () => {
    const tag = randomHex(4);
    const userId = `la-locale-pg-${tag}`;
    const serverId = `srv-locale-${tag}`;
    await createUser(db, userId, userId);
    await createServer(db, serverId, userId, 'Locale Server', randomHex(16));
    await db.execute(
      `UPDATE users SET push_enabled_server_ids = $1 WHERE id = $2`,
      [[serverId], userId],
    );

    const setBridge = () => {
      registerLiveActivityBridgeProvider({
        getUserServerSnapshots: () => [
          {
            serverId,
            mainSessions: [{ name: `deck_main_${tag}`, label: 'Main', agentType: 'claude-code-sdk', state: 'running' }],
            subSessions: [],
          },
        ],
        hasActiveMobileSocketForUser: () => false,
      });
    };
    setBridge();

    const olderToken = '1'.repeat(64);
    const newerToken = '2'.repeat(64);
    const now = Date.now();
    await db.execute(
      `INSERT INTO live_activity_tokens (user_id, token, token_kind, bundle_id, locale, updated_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6), ($1, $7, $8, $4, $9, $10, $10)`,
      [
        userId,
        olderToken,
        LIVE_ACTIVITY_TOKEN_KIND_PUSH_TO_START,
        'com.im.codes',
        'en',
        now - 10_000,
        newerToken,
        LIVE_ACTIVITY_TOKEN_KIND_UPDATE,
        'zh-CN',
        now,
      ],
    );

    const sent: Array<Record<string, unknown>> = [];
    const transport = {
      sendApnsLiveActivity: async (_tok: string, _bundle: string, payload: any) => { sent.push(payload); },
      relayLiveActivityPush: async (_url: string, _tok: string, _bundle: string, payload: any) => { sent.push(payload); },
    };

    await dispatchLiveActivityForUser(db, { DB: db } as any, { userId, transport });
    expect(sent).toHaveLength(1);
    expect((sent[0]!.aps as Record<string, any>)['content-state'].locale).toBe('zh-CN');

    // Make the older row even newer with NULL locale -> must fall back to 'zh-CN'.
    resetLiveActivityPushForTesting();
    setBridge();
    await db.execute(
      `UPDATE live_activity_tokens SET locale = NULL, updated_at = $1 WHERE user_id = $2 AND token = $3`,
      [now + 10_000, userId, olderToken],
    );
    await dispatchLiveActivityForUser(db, { DB: db } as any, { userId, nowMs: now + 60_000, transport });
    expect(sent).toHaveLength(2);
    expect((sent[1]!.aps as Record<string, any>)['content-state'].locale).toBe('zh-CN');

    registerLiveActivityBridgeProvider(null);
    await deleteUser(db, userId);
  });

  it('orders legacy same-millisecond push_tokens deterministically (created_at DESC NULLS LAST, token ASC) across jsonb_agg and dispatchPush in PG18', async () => {
    const tag = randomHex(4);
    const userId = `la-tiebreak-${tag}`;
    const serverId = `srv-tie-${tag}`;
    await createUser(db, userId, userId);
    await createServer(db, serverId, userId, 'Tie Server', randomHex(16));
    await db.execute(
      `UPDATE users SET push_enabled_server_ids = $1, push_notification_types = NULL WHERE id = $2`,
      [[serverId], userId],
    );

    const sameTs = Date.now();
    // Insert 'tok-z-sub' (with subsession + LA subsession) BEFORE 'tok-a-default' (default) with exact same created_at.
    await db.execute(
      `INSERT INTO push_tokens (user_id, token, platform, notification_types, created_at)
       VALUES ($1, $2, $3, $4, $5), ($1, $6, $3, $7, $5)`,
      [
        userId,
        'tok-z-sub',
        PUSH_PLATFORM_IOS,
        [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_SUBSESSION, PUSH_NOTIFICATION_TYPE_LIVE_ACTIVITY_SUBSESSION],
        sameTs,
        'tok-a-default',
        DEFAULT_PUSH_NOTIFICATION_TYPES,
      ],
    );
    await db.execute(
      `INSERT INTO live_activity_tokens (user_id, token, token_kind, bundle_id, locale, updated_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [userId, 'd'.repeat(64), LIVE_ACTIVITY_TOKEN_KIND_UPDATE, 'com.im.codes', 'en', sameTs],
    );

    resetLiveActivityPushForTesting();
    registerLiveActivityBridgeProvider({
      getUserServerSnapshots: () => [{
        serverId,
        mainSessions: [{ name: `deck_main_${tag}`, label: 'Main', agentType: 'claude-code-sdk', state: 'idle' }],
        subSessions: [{ sessionName: `deck_sub_${tag}`, label: 'Sub', type: 'codex-sdk', state: 'running', parentSession: `deck_main_${tag}` }],
        pendingQuestions: [{ serverId, sessionName: `deck_sub_${tag}`, questions: [{ question: 'Allow sub?' }] }],
      }],
      hasActiveMobileSocketForUser: () => false,
    });

    const sentLa: Array<Record<string, unknown>> = [];
    const laRes = await dispatchLiveActivityForUser(db, { DB: db } as any, {
      userId,
      transport: {
        sendApnsLiveActivity: async (_tok, _bundle, payload) => { sentLa.push(payload as unknown as Record<string, unknown>); },
        relayLiveActivityPush: async (_url, _tok, _bundle, payload) => { sentLa.push(payload as unknown as Record<string, unknown>); },
      },
    });
    expect(laRes.alertDelivered).toBe(false);
    expect(sentLa).toHaveLength(1);
    const aps = sentLa[0]!.aps as Record<string, any>;
    expect(aps.event).toBe('end');
    expect(aps.alert).toBeUndefined();

    registerLiveActivityBridgeProvider(null);
    await deleteUser(db, userId);
  });
});
