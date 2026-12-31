import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import {
  ADVISORY_COUNCIL_API_PATH,
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_OUTCOME,
  ADVISORY_COUNCIL_TEMPLATES,
  ADVISORY_COUNCIL_WIRE_MSG,
} from '../../shared/advisory-council.js';
import {
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_STATUS,
} from '../../shared/quick-collab-votes.js';
import {
  advisoryCouncilRoutes,
  setAdvisoryCouncilRouteDepsForTests,
} from '../src/routes/advisory-council.js';
import {
  __clearPendingAdvisoryCouncilRpcsForTests,
  handleAdvisoryCouncilWsMessage,
  persistAdvisoryCouncilConfigOnServer,
  registerPendingAdvisoryCouncilRpc,
} from '../src/ws/advisory-council-rpc.js';
import {
  closeExpiredCouncilVotes,
  quickCollabVoteRoutes,
} from '../src/routes/quick-collab-votes.js';
import { __setQuickCollabRuntimeDepsForTests } from '../src/routes/quick-collab.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_SECRET = 'test-advisory-council-jwt-secret-0123456789';

interface FakeSessionRow {
  server_id: string;
  name: string;
  advisory_council_json: string | null;
  transport_config: Record<string, unknown>;
}

interface FakeVoteRow {
  id: string;
  thread_id: string | null;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  question: string;
  options_json: string;
  eligible_voters_json: string;
  ballots_json: string;
  status: 'open' | 'closed';
  visibility: 'blind' | 'public';
  review_kind: 'general' | 'council';
  decision_summary: string | null;
  objective_anchor: string | null;
  timeout_at: number | null;
  council_outcome: string | null;
  winner_index: number | null;
  version: number;
  created_at: number;
  closed_at: number | null;
}

function createFakeCouncilDb() {
  const servers = new Map<string, { id: string; user_id: string; name: string }>([
    ['srv_1', { id: 'srv_1', user_id: 'u_owner', name: 'Main Server' }],
  ]);
  const sessions = new Map<string, FakeSessionRow>([
    [
      'srv_1/deck_app_brain',
      {
        server_id: 'srv_1',
        name: 'deck_app_brain',
        advisory_council_json: null,
        transport_config: { mode: 'native', concurrentKey: 'kept' },
      },
    ],
  ]);
  const votes = new Map<string, FakeVoteRow>();
  const wakeups: Array<{ id: string; body: string; batchId: string }> = [];
  const lockedVotes = new Set<string>();
  let failNextSessionUpdate = false;

  const queryOne = async <T>(sql: string, params: unknown[] = []): Promise<T | null> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, user_id FROM servers WHERE id = $1')) {
      const row = servers.get(String(params[0]));
      return (row ? { id: row.id, user_id: row.user_id } : null) as T | null;
    }
    if (s.startsWith('SELECT name FROM servers WHERE id = $1')) {
      const row = servers.get(String(params[0]));
      return (row ? { name: row.name } : null) as T | null;
    }
    if (s.startsWith('SELECT name FROM sessions WHERE server_id = $1 AND name = $2')) {
      const row = sessions.get(`${params[0]}/${params[1]}`);
      return (row ? { name: row.name } : null) as T | null;
    }
    if (s.startsWith('SELECT id, status FROM users WHERE id = $1')) {
      return { id: String(params[0]), status: 'active' } as T;
    }
    if (s.startsWith('SELECT status FROM users WHERE id = $1')) {
      return { status: 'active' } as T;
    }
    const userStatus = activeUserAnswer(s);
    if (userStatus) return userStatus as T;
    if (s.startsWith('SELECT advisory_council_json, transport_config FROM sessions WHERE server_id = $1 AND name = $2')) {
      const row = sessions.get(`${params[0]}/${params[1]}`);
      return (row ? { advisory_council_json: row.advisory_council_json, transport_config: row.transport_config } : null) as T | null;
    }
    if (s.startsWith('UPDATE sessions SET advisory_council_json = $3, transport_config = jsonb_set(')) {
      if (failNextSessionUpdate) {
        failNextSessionUpdate = false;
        throw new Error('simulated db write failure');
      }
      const key = `${params[0]}/${params[1]}`;
      const row = sessions.get(key);
      if (!row) return null;
      const existingUpdatedAt = Number((row.transport_config?.advisoryCouncil as { updatedAt?: number } | undefined)?.updatedAt ?? 0);
      const incomingUpdatedAt = Number(params[3]);
      if (existingUpdatedAt > incomingUpdatedAt) return null;
      const parsed = JSON.parse(String(params[2]));
      row.advisory_council_json = String(params[2]);
      // Simulate atomic jsonb_set preserving all other concurrent keys.
      row.transport_config = { ...row.transport_config, advisoryCouncil: parsed };
      return { name: row.name } as T;
    }
    if (s.startsWith('SELECT * FROM quick_collab_votes WHERE id = $1')) {
      const row = votes.get(String(params[0]));
      return (row ? { ...row } : null) as T | null;
    }
    if (s.startsWith('UPDATE quick_collab_votes SET status = $1, winner_index = $2, closed_at = $3, council_outcome = $4, version = version + 1 WHERE id = $5 AND status = $6 RETURNING *')) {
      const row = votes.get(String(params[4]));
      if (!row || row.status !== params[5]) return null;
      row.status = params[0] as 'closed';
      row.winner_index = params[1] as number | null;
      row.closed_at = params[2] as number;
      row.council_outcome = params[3] as string | null;
      row.version += 1;
      return { ...row } as T;
    }
    if (s.startsWith('INSERT INTO quick_collab_messages')) {
      const batchId = String(params[3]);
      if (wakeups.some((w) => w.batchId === batchId)) return null;
      const id = String(params[0]);
      wakeups.push({ id, body: String(params[13]), batchId });
      return { id } as T;
    }
    return null;
  };

  const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM quick_collab_votes WHERE status = $1 AND review_kind = $2 AND timeout_at IS NOT NULL AND timeout_at <= $3')) {
      const now = Number(params[2]);
      const limit = Number(params[3] ?? 50);
      const expired: FakeVoteRow[] = [];
      for (const row of votes.values()) {
        if (expired.length >= limit) break;
        if (
          row.status === params[0]
          && row.review_kind === params[1]
          && row.timeout_at !== null
          && row.timeout_at <= now
          && !lockedVotes.has(row.id)
        ) {
          lockedVotes.add(row.id);
          expired.push({ ...row });
        }
      }
      return expired as T[];
    }
    return [];
  };

  const db = {
    query,
    queryOne,
    execute: async () => 0,
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      try {
        return await fn(db as unknown as Database);
      } finally {
        lockedVotes.clear();
      }
    },
  } as unknown as Database;

  return {
    db,
    servers,
    sessions,
    votes,
    wakeups,
    setFailNextSessionUpdate: (v: boolean) => { failNextSessionUpdate = v; },
  };
}

function makeApp(db: Database) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.env = {
      DB: db,
      JWT_SIGNING_KEY: JWT_SECRET,
      ENVIRONMENT: 'test',
    } as unknown as Env;
    await next();
  });
  app.route(ADVISORY_COUNCIL_API_PATH, advisoryCouncilRoutes);
  app.route(QUICK_COLLAB_VOTE_API_PATH, quickCollabVoteRoutes);
  return app;
}

async function authHeader(userId: string) {
  const token = signJwt({ sub: userId, role: 'owner', type: 'web' }, JWT_SECRET, 3600);
  return { Authorization: `Bearer ${token}` };
}

describe('server Advisory Council routes, RPC, migration, and timeout auto-close', () => {
  afterEach(() => {
    setAdvisoryCouncilRouteDepsForTests(null);
    __clearPendingAdvisoryCouncilRpcsForTests();
    vi.restoreAllMocks();
  });

  it('defines idempotent rolling-safe DDL in 185_advisory_council.sql', () => {
    const sqlPath = path.resolve(process.cwd(), 'src/db/migrations/185_advisory_council.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS review_kind TEXT NOT NULL DEFAULT 'general'");
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_quick_collab_votes_open_timeout');
    expect(sql).toContain('NOT i.indisvalid');
  });

  it('serves templates, config, apply (0/1/3/5), delete slot, and rejects 6/unknown/non-owner/sub-session', async () => {
    const fake = createFakeCouncilDb();
    const app = makeApp(fake.db);
    const ownerHeaders = await authHeader('u_owner');
    const otherHeaders = await authHeader('u_other');

    const tplRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/templates`, { headers: ownerHeaders });
    expect(tplRes.status).toBe(200);
    const tplJson = await tplRes.json() as { maxAdvisors: number; templates: unknown[] };
    expect(tplJson.maxAdvisors).toBe(ADVISORY_COUNCIL_MAX_ADVISORS);
    expect(tplJson.templates).toHaveLength(ADVISORY_COUNCIL_TEMPLATES.length);

    expect((await app.request(`${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`, { headers: otherHeaders })).status).toBe(403);
    expect((await app.request(`${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_sub_worker_1`, { headers: ownerHeaders })).status).toBe(403);

    const missingTpl = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', templateId: 'no_such_template' }),
    });
    expect(missingTpl.status).toBe(404);

    const tooMany = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionName: 'deck_app_brain',
        slots: Array.from({ length: 6 }, (_, i) => ({ slotId: `slot_${i + 1}`, roleKey: `r_${i + 1}`, roleLabel: `Role ${i + 1}` })),
      }),
    });
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as { error: string }).error).toBe(ADVISORY_COUNCIL_ERRORS.LIMIT_EXCEEDED);

    setAdvisoryCouncilRouteDepsForTests({
      getBridge: () => ({
        sendAdvisoryCouncilRpc: async (params) => ({
          ok: true,
          config: {
            templateId: params.templateId ?? null,
            slots: params.action === 'remove_slot'
              ? []
              : [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv_1' }],
            updatedAt: 9999,
          },
        }),
      }),
    });
    expect((await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', templateId: 'lightweight_1' }),
    })).status).toBe(200);
    expect((await app.request(`${ADVISORY_COUNCIL_API_PATH}/slots/slot_1?serverId=srv_1&sessionName=deck_app_brain`, {
      method: 'DELETE',
      headers: ownerHeaders,
    })).status).toBe(200);

    // Rejects invalid defaultVisibility and out-of-bounds timeoutSec with 400.
    const badVisRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', templateId: 'lightweight_1', defaultVisibility: 'loud' }),
    });
    expect(badVisRes.status).toBe(400);
    const badTimeoutRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', templateId: 'lightweight_1', timeoutSec: 301 }),
    });
    expect(badTimeoutRes.status).toBe(400);

    // Forwards, persists, and reads back defaultVisibility & timeoutSec end-to-end.
    const forwarded: Record<string, unknown>[] = [];
    setAdvisoryCouncilRouteDepsForTests({
      getBridge: () => ({
        sendToDaemon: (payload: string) => {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          forwarded.push(parsed);
          void handleAdvisoryCouncilWsMessage(fake.db, 'srv_1', {
            type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
            requestId: String(parsed.requestId),
            sessionName: String(parsed.sessionName),
            result: {
              ok: true,
              config: {
                templateId: (parsed.templateId as string | null | undefined) ?? null,
                slots: [],
                defaultVisibility: parsed.defaultVisibility,
                timeoutSec: parsed.timeoutSec,
                updatedAt: 12345,
              },
            },
          });
          return true;
        },
      }),
    });
    const advApplyRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionName: 'deck_app_brain',
        defaultVisibility: 'public',
        timeoutSec: 300,
      }),
    });
    expect(advApplyRes.status).toBe(200);
    expect(forwarded[0]).toMatchObject({ defaultVisibility: 'public', timeoutSec: 300 });
    const getAdvRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`, {
      headers: ownerHeaders,
    });
    expect(getAdvRes.status).toBe(200);
    const getAdvJson = await getAdvRes.json() as { config: { defaultVisibility?: string; timeoutSec?: number } };
    expect(getAdvJson.config.defaultVisibility).toBe('public');
    expect(getAdvJson.config.timeoutSec).toBe(300);
  });

  it('uses atomic jsonb_set preserving concurrent keys, rejects stale writes, and surfaces DB failures (P0-8)', async () => {
    const fake = createFakeCouncilDb();
    const broadcasts: Record<string, unknown>[] = [];

    const offline = await registerPendingAdvisoryCouncilRpc({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      sendToDaemon: () => false,
      action: 'apply',
      templateId: 'lightweight_1',
    });
    expect(offline.ok).toBe(false);
    expect(offline.error).toBe(ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE);

    // First write succeeds and preserves unrelated concurrent keys (`mode`, `concurrentKey`).
    let sentFrame: Record<string, unknown> | null = null;
    const rpcPromise = registerPendingAdvisoryCouncilRpc({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      sendToDaemon: (payload) => { sentFrame = JSON.parse(payload); return true; },
      action: 'apply',
      templateId: 'general_3',
    });
    await handleAdvisoryCouncilWsMessage(
      fake.db,
      'srv_1',
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
        requestId: String(sentFrame?.requestId),
        sessionName: 'deck_app_brain',
        result: {
          ok: true,
          config: { templateId: 'general_3', slots: [], updatedAt: 5000 },
        },
      },
      (f) => broadcasts.push(f),
    );
    expect((await rpcPromise).ok).toBe(true);
    const stored = fake.sessions.get('srv_1/deck_app_brain')!;
    expect(stored.transport_config.mode).toBe('native');
    expect(stored.transport_config.concurrentKey).toBe('kept');
    expect(broadcasts).toHaveLength(1);

    // Stale CONFIG_SYNC with older updatedAt does NOT overwrite or broadcast.
    await handleAdvisoryCouncilWsMessage(
      fake.db,
      'srv_1',
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC,
        sessionName: 'deck_app_brain',
        config: { templateId: 'lightweight_1', slots: [], updatedAt: 4000 },
      },
      (f) => broadcasts.push(f),
    );
    expect((stored.transport_config.advisoryCouncil as { templateId?: string }).templateId).toBe('general_3');
    expect(broadcasts).toHaveLength(1);

    // DB write failure causes APPLY_RESULT to resolve ok:false and suppresses broadcast.
    fake.setFailNextSessionUpdate(true);
    let sentFrame2: Record<string, unknown> | null = null;
    const rpcFailPromise = registerPendingAdvisoryCouncilRpc({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      sendToDaemon: (payload) => { sentFrame2 = JSON.parse(payload); return true; },
      action: 'apply',
      templateId: 'ops_infra_2',
    });
    await handleAdvisoryCouncilWsMessage(
      fake.db,
      'srv_1',
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
        requestId: String(sentFrame2?.requestId),
        sessionName: 'deck_app_brain',
        result: { ok: true, config: { templateId: 'ops_infra_2', slots: [], updatedAt: 6000 } },
      },
      (f) => broadcasts.push(f),
    );
    const failRes = await rpcFailPromise;
    expect(failRes.ok).toBe(false);
    expect(broadcasts).toHaveLength(1);

    // Missing session returns ok:false cleanly.
    const missing = await persistAdvisoryCouncilConfigOnServer(fake.db, 'srv_1', 'missing_brain', {
      templateId: 'lightweight_1',
      slots: [],
      updatedAt: 10,
    });
    expect(missing.ok).toBe(false);

    // Partial-failure APPLY_RESULT (ok:false WITH converged config) MUST persist & broadcast once
    // while keeping ok:false, so GET /config returns the exact surviving slot (not stale JSON).
    let sentFrame3: Record<string, unknown> | null = null;
    const rpcPartialPromise = registerPendingAdvisoryCouncilRpc({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      sendToDaemon: (payload) => { sentFrame3 = JSON.parse(payload); return true; },
      action: 'apply',
      slots: [],
    });
    const broadcastsBefore = broadcasts.length;
    await handleAdvisoryCouncilWsMessage(
      fake.db,
      'srv_1',
      {
        type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
        requestId: String(sentFrame3?.requestId),
        sessionName: 'deck_app_brain',
        result: {
          ok: false,
          error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
          message: 'slot_1 stopped, slot_2 refused',
          config: {
            templateId: null,
            slots: [{ slotId: 'slot_2', roleKey: 'sec', roleLabel: 'Sec Advisor', roleGuidance: 'Check tenant ACL', effort: 'medium', sessionName: 'deck_sub_c2' }],
            updatedAt: 7000,
          },
        },
      },
      (f) => broadcasts.push(f),
    );
    const partialRes = await rpcPartialPromise;
    expect(partialRes.ok).toBe(false);
    expect(partialRes.config?.slots).toHaveLength(1);
    expect(broadcasts).toHaveLength(broadcastsBefore + 1);
    const app = makeApp(fake.db);
    const ownerHeaders = await authHeader('u_owner');
    const getAfterPartial = await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`,
      { headers: ownerHeaders },
    );
    expect(getAfterPartial.status).toBe(200);
    const getJson = await getAfterPartial.json() as { config: { slots: Array<{ slotId: string; roleGuidance?: string; effort?: string }> } };
    expect(getJson.config.slots).toEqual([
      expect.objectContaining({ slotId: 'slot_2', roleGuidance: 'Check tenant ACL', effort: 'medium' }),
    ]);
  });

  it('settles target row past 50-vote backlog on cast/close and skips general votes in timeout sweep (P0-6)', async () => {
    const fake = createFakeCouncilDb();
    const browserFrames: Record<string, unknown>[] = [];
    __setQuickCollabRuntimeDepsForTests({
      now: () => 10_000,
      getBridge: () => ({
        isDaemonConnected: () => false,
        tryBroadcastToBrowsers: (f: Record<string, unknown>) => { browserFrames.push(f); return true; },
        trySendQuickCollabFrame: () => true,
      }) as unknown as ReturnType<typeof import('../src/routes/quick-collab.js').getQuickCollabRuntimeDeps>['getBridge'] extends (s: string) => infer R ? R : never,
      publishNotify: async () => false,
    } as never);

    // General vote with legacy timeout_at MUST NEVER be swept/closed by timeout.
    fake.votes.set('qcv_general_legacy', {
      id: 'qcv_general_legacy',
      thread_id: null,
      user_id: 'u_owner',
      host_server_id: 'srv_1',
      host_session_key: 'deck_app_brain',
      question: 'General poll?',
      options_json: JSON.stringify(['Yes', 'No']),
      eligible_voters_json: JSON.stringify([{ voterKey: 'srv_1/a1', serverId: 'srv_1', sessionKey: 'a1', alias: 'A1' }]),
      ballots_json: '[]',
      status: QUICK_COLLAB_VOTE_STATUS.OPEN,
      visibility: 'blind',
      review_kind: 'general',
      decision_summary: null,
      objective_anchor: null,
      timeout_at: 1000,
      council_outcome: null,
      winner_index: null,
      version: 1,
      created_at: 100,
      closed_at: null,
    });

    // Seed 55 expired council votes so `qcv_exp_55` sits past the global batch size of 50.
    for (let i = 1; i <= 55; i += 1) {
      fake.votes.set(`qcv_exp_${i}`, {
        id: `qcv_exp_${i}`,
        thread_id: null,
        user_id: 'u_owner',
        host_server_id: 'srv_1',
        host_session_key: 'deck_app_brain',
        question: `Expired #${i}?`,
        options_json: JSON.stringify(['Approve', 'Revise']),
        eligible_voters_json: JSON.stringify([{ voterKey: 'srv_1/a1', serverId: 'srv_1', sessionKey: 'a1', alias: 'Risk' }]),
        ballots_json: i === 55
          ? JSON.stringify([{ voterKey: 'srv_1/a1', alias: 'Risk', optionIndex: 1, reason: 'Check rollback', isHuman: false, votedAt: 5000 }])
          : '[]',
        status: QUICK_COLLAB_VOTE_STATUS.OPEN,
        visibility: 'blind',
        review_kind: 'council',
        decision_summary: null,
        objective_anchor: null,
        timeout_at: 9000,
        council_outcome: null,
        winner_index: null,
        version: 1,
        created_at: 1000,
        closed_at: null,
      });
    }

    const app = makeApp(fake.db);
    const ownerHeaders = await authHeader('u_owner');

    // Cast on #55 settles that exact target row under lock and returns 409 vote_closed (no late ballot accepted).
    const castRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/qcv_exp_55/cast`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionIndex: 0 }),
    });
    expect(castRes.status).toBe(409);
    expect(fake.votes.get('qcv_exp_55')?.status).toBe('closed');
    expect(fake.votes.get('qcv_exp_55')?.council_outcome).toBe(ADVISORY_COUNCIL_OUTCOME.SELF_CORRECTED);

    // Manual close on already-expired #54 settles via timeout path (TIMEOUT_CLOSED).
    const closeRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/qcv_exp_54/close`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(closeRes.status).toBe(200);
    expect(fake.votes.get('qcv_exp_54')?.council_outcome).toBe(ADVISORY_COUNCIL_OUTCOME.TIMEOUT_CLOSED);
    expect(fake.wakeups.find((w) => w.batchId.includes('qcv_exp_54'))?.body).toContain('Timed Out');

    // Concurrent global sweeps close remaining expired council votes, NEVER double-closing or touching `general`.
    const [closedA, closedB] = await Promise.all([
      closeExpiredCouncilVotes(fake.db, 10_000),
      closeExpiredCouncilVotes(fake.db, 10_000),
    ]);
    const uniqueClosed = new Set([...closedA, ...closedB].map((v) => v.id));
    expect(closedA.length + closedB.length).toBe(53);
    expect(uniqueClosed.size).toBe(53);
    expect(fake.votes.get('qcv_general_legacy')?.status).toBe('open');
  });

  it('persists tri-state driftWatchdogMode, computes effectiveDriftWatchdog across org bind/unbind, rejects invalid mode, and handles drift-alert ack RPC', async () => {
    const fake = createFakeCouncilDb();
    let orgBound = false;
    const broadcasts: Array<Record<string, unknown>> = [];

    setAdvisoryCouncilRouteDepsForTests({
      isSessionOrgBound: () => orgBound,
      getBridge: () => ({
        sendAdvisoryCouncilRpc: async (params) => {
          const nextCfg = {
            templateId: params.templateId ?? null,
            slots: params.slots ?? [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger' }],
            defaultVisibility: params.defaultVisibility ?? 'blind',
            timeoutSec: params.timeoutSec ?? 75,
            driftWatchdogMode: params.driftWatchdogMode ?? 'auto',
            updatedAt: 5000,
          };
          await persistAdvisoryCouncilConfigOnServer(fake.db, 'srv_1', params.sessionName, nextCfg);
          return { ok: true, config: nextCfg };
        },
        sendAdvisoryCouncilDriftAckRpc: async ({ sessionName, alertId }) => {
          const acked = {
            alertId,
            sessionName,
            driftClass: 'goal_drift' as const,
            summary: 'Resolved',
            trigger: 'milestone' as const,
            acknowledged: true,
            acknowledgedAt: 6000,
            createdAt: 4000,
          };
          broadcasts.push({ type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ALERT_UPDATED, serverId: 'srv_1', sessionName, alert: acked });
          return { ok: true, alert: acked };
        },
      }),
    });

    const app = makeApp(fake.db);
    const ownerHeaders = await authHeader('u_owner');

    // Legacy config without driftWatchdogMode defaults to auto -> personal_default_off.
    const cfgLegacy = await (await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`,
      { headers: ownerHeaders },
    )).json() as { config: { driftWatchdogMode: string; effectiveDriftWatchdog: { enabled: boolean; source: string } } };
    expect(cfgLegacy.config.driftWatchdogMode).toBe('auto');
    expect(cfgLegacy.config.effectiveDriftWatchdog).toEqual({ enabled: false, source: 'personal_default_off' });

    // Invalid driftWatchdogMode rejected with 400.
    const badMode = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', driftWatchdogMode: 'always' }),
    });
    expect(badMode.status).toBe(400);

    // Apply auto with 1 slot; flip orgBound -> org_default_on.
    const applyAuto = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', driftWatchdogMode: 'auto' }),
    });
    expect(applyAuto.status).toBe(200);
    orgBound = true;
    const cfgOrgAuto = await (await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`,
      { headers: ownerHeaders },
    )).json() as { config: { effectiveDriftWatchdog: { enabled: boolean; source: string } } };
    expect(cfgOrgAuto.config.effectiveDriftWatchdog).toEqual({ enabled: true, source: 'org_default_on' });

    // Explicit OFF stays OFF even while org-bound.
    await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', driftWatchdogMode: 'off' }),
    });
    const cfgOrgOff = await (await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`,
      { headers: ownerHeaders },
    )).json() as { config: { driftWatchdogMode: string; effectiveDriftWatchdog: { enabled: boolean; source: string } } };
    expect(cfgOrgOff.config.driftWatchdogMode).toBe('off');
    expect(cfgOrgOff.config.effectiveDriftWatchdog).toEqual({ enabled: false, source: 'explicit_off' });

    // Explicit ON stays ON even when unbound.
    orgBound = false;
    await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', driftWatchdogMode: 'on' }),
    });
    const cfgPersonalOn = await (await app.request(
      `${ADVISORY_COUNCIL_API_PATH}/config?serverId=srv_1&sessionName=deck_app_brain`,
      { headers: ownerHeaders },
    )).json() as { config: { driftWatchdogMode: string; effectiveDriftWatchdog: { enabled: boolean; source: string } } };
    expect(cfgPersonalOn.config.driftWatchdogMode).toBe('on');
    expect(cfgPersonalOn.config.effectiveDriftWatchdog).toEqual({ enabled: true, source: 'explicit_on' });

    // Drift alert ack endpoint authorizes main session and returns acked alert.
    const ackRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/drift-alerts/adrift_42/ack?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain' }),
    });
    expect(ackRes.status).toBe(200);
    const ackBody = await ackRes.json() as { ok: boolean; alert: { alertId: string; acknowledged: boolean } };
    expect(ackBody.ok).toBe(true);
    expect(ackBody.alert.alertId).toBe('adrift_42');
    expect(ackBody.alert.acknowledged).toBe(true);
    expect(broadcasts).toHaveLength(1);
  });

  it('preserves `this` receiver when falling back to bridge.sendToDaemon for drift ack and apply RPCs', async () => {
    const fake = createFakeCouncilDb();
    class BridgeWithReceiver {
      private readonly seenTypes: string[] = [];
      private parseJsonObject(raw: string): Record<string, unknown> | null {
        try {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
      sendToDaemon(payload: string): boolean {
        const frame = this.parseJsonObject(payload);
        if (!frame || typeof frame.requestId !== 'string' || typeof frame.type !== 'string') return false;
        this.seenTypes.push(frame.type);
        queueMicrotask(() => {
          if (frame.type === ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_REQUEST) {
            void handleAdvisoryCouncilWsMessage(fake.db, 'srv_1', {
              type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_RESULT,
              requestId: frame.requestId,
              sessionName: frame.sessionName,
              result: {
                ok: true,
                alert: {
                  alertId: frame.alertId,
                  sessionName: frame.sessionName,
                  driftClass: 'retry_loop',
                  summary: 'Cleared via fallback sendToDaemon',
                  trigger: 'retry_loop',
                  acknowledged: true,
                  acknowledgedAt: 7000,
                  createdAt: 5000,
                },
              },
            });
          } else if (frame.type === ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST) {
            void handleAdvisoryCouncilWsMessage(fake.db, 'srv_1', {
              type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT,
              requestId: frame.requestId,
              sessionName: frame.sessionName,
              result: {
                ok: true,
                config: {
                  templateId: null,
                  slots: [],
                  defaultVisibility: 'blind',
                  timeoutSec: 75,
                  driftWatchdogMode: frame.driftWatchdogMode,
                  updatedAt: 8000,
                },
              },
            });
          }
        });
        return true;
      }
      getSeen() {
        return [...this.seenTypes];
      }
    }

    const bridge = new BridgeWithReceiver();
    setAdvisoryCouncilRouteDepsForTests({
      isSessionOrgBound: () => false,
      getBridge: () => bridge,
    });

    const app = makeApp(fake.db);
    const ownerHeaders = await authHeader('u_owner');

    const applyRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/apply?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain', driftWatchdogMode: 'on' }),
    });
    expect(applyRes.status).toBe(200);

    const ackRes = await app.request(`${ADVISORY_COUNCIL_API_PATH}/drift-alerts/adrift_fallback/ack?serverId=srv_1`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionName: 'deck_app_brain' }),
    });
    expect(ackRes.status).toBe(200);
    const ackBody = await ackRes.json() as { ok: boolean; alert: { alertId: string; acknowledged: boolean } };
    expect(ackBody.ok).toBe(true);
    expect(ackBody.alert.alertId).toBe('adrift_fallback');
    expect(ackBody.alert.acknowledged).toBe(true);
    expect(bridge.getSeen()).toEqual([
      ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST,
      ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_REQUEST,
    ]);
  });
});
