import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { computeMigrationChecksum, isAcceptedEquivalentChecksum, runMigrations } from '../src/db/migrate.js';
import { splitSqlStatements } from '../src/db/sql-lexer.js';
import type { Env } from '../src/env.js';
import { createServer, createUser } from '../src/db/queries.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import {
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_STATUS,
  quickCollabVoteOwnerKey,
  quickCollabVoteVoterKey,
  quickCollabVoteWakeupBatchId,
  type QuickCollabVoteRecord,
} from '../../shared/quick-collab-votes.js';
import { __setQuickCollabRuntimeDepsForTests } from '../src/routes/quick-collab.js';

let db: Database;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterEach(() => {
  __setQuickCollabRuntimeDepsForTests(null);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.close();
});

describe('quick_collab_votes migration 170 & production route concurrency (real PostgreSQL)', () => {
  it('applies migration 170 idempotently, upgrades legacy rows missing version, enforces defaults/CHECK/indexes', async () => {
    const sql = readFileSync(
      resolve(import.meta.dirname, '../src/db/migrations/170_quick_collab_votes.sql'),
      'utf8',
    );
    const userId = `u_vote_mig_${randomUUID()}`;
    await createUser(db, userId, `${userId}@example.com`, 'Vote Mig Tester');

    const statements = splitSqlStatements(sql);
    const applyStatements = async () => {
      for (const stmt of statements) {
        await db.execute(stmt.raw);
      }
    };

    await applyStatements();
    await applyStatements();

    // Simulate legacy table lacking version column and confirm ALTER TABLE ADD COLUMN IF NOT EXISTS upgrades it.
    await db.execute('ALTER TABLE quick_collab_votes DROP COLUMN IF EXISTS version');
    await applyStatements();

    const voteId = `qcv_mig_${randomUUID()}`;
    const inserted = await db.queryOne<{
      id: string;
      status: string;
      ballots_json: string;
      version: string | number;
    }>(
      `INSERT INTO quick_collab_votes (
         id, user_id, host_server_id, host_session_key,
         question, options_json, eligible_voters_json, created_at
       ) VALUES ($1, $2, 'srv_1', 'deck_proj_brain', 'Q?', '["A","B"]', '[]', $3)
       RETURNING id, status, ballots_json, version`,
      [voteId, userId, Date.now()],
    );
    expect(inserted).toMatchObject({
      id: voteId,
      status: QUICK_COLLAB_VOTE_STATUS.OPEN,
      ballots_json: '[]',
    });
    expect(Number(inserted?.version)).toBe(1);

    await expect(
      db.execute(
        `INSERT INTO quick_collab_votes (
           id, user_id, host_server_id, host_session_key,
           question, options_json, eligible_voters_json, status, created_at
         ) VALUES ($1, $2, 'srv_1', 'deck_proj_brain', 'Q?', '["A","B"]', '[]', 'bogus', $3)`,
        [`qcv_bad_${randomUUID()}`, userId, Date.now()],
      ),
    ).rejects.toThrow();

    const indexes = await db.query<{ indexname: string; indisvalid: boolean }>(
      `SELECT c.relname AS indexname, i.indisvalid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relname = 'quick_collab_votes'
        ORDER BY c.relname`,
    );
    expect(indexes).toEqual([
      { indexname: 'idx_quick_collab_votes_host_created', indisvalid: true },
      { indexname: 'idx_quick_collab_votes_open_timeout', indisvalid: true },
      { indexname: 'idx_quick_collab_votes_thread', indisvalid: true },
      { indexname: 'quick_collab_votes_pkey', indisvalid: true },
    ]);
    expect(
      isAcceptedEquivalentChecksum(
        '170_quick_collab_votes.sql',
        '7fadb49fd470db97c0f0d73190b1569c061cdf13a83314f71a1f733f7c5670f9',
        computeMigrationChecksum(sql),
      ),
    ).toBe(true);
  });

  it('drives production create/recast/concurrent cast routes against real PostgreSQL FOR UPDATE lock with zero lost ballots and one wakeup', async () => {
    const nowMs = Date.now();
    const jwtKey = 'test-pg-vote-jwt-signing-key-0123456789';
    const userId = `u_vote_rt_${randomUUID()}`;
    const serverId = `srv_vote_${randomUUID()}`;
    const serverToken = `tok_${randomUUID()}`;

    await createUser(db, userId, `${userId}@example.com`, 'Vote Route PG Tester');
    await createServer(db, serverId, userId, 'vote-pg-box', sha256Hex(serverToken));
    await db.execute(
      `INSERT INTO sessions (id, server_id, name, project_name, label, role, agent_type, state, created_at, updated_at)
       VALUES ($1, $2, 'deck_host_brain', 'host', 'Host', 'brain', 'claude-code', 'idle', $3, $3),
              ($4, $2, 'deck_a_brain', 'alpha', 'Alpha', 'brain', 'codex-sdk', 'idle', $3, $3),
              ($5, $2, 'deck_b_brain', 'beta', 'Beta', 'brain', 'claude-code-sdk', 'idle', $3, $3)`,
      [`sess_h_${randomUUID()}`, serverId, nowMs, `sess_a_${randomUUID()}`, `sess_b_${randomUUID()}`],
    );
    await db.execute(
      `INSERT INTO quick_collab_agents (
         id, user_id, host_server_id, host_session_key,
         target_server_id, target_session_key, target_kind, custom_alias, sort_order, created_at, updated_at
       ) VALUES ($1, $2, $3, 'deck_host_brain', $3, 'deck_a_brain', 'main', 'Alice', 1, $4, $4),
                ($5, $2, $3, 'deck_host_brain', $3, 'deck_b_brain', 'main', 'Bob', 2, $4, $4)`,
      [`ag_a_${randomUUID()}`, userId, serverId, nowMs, `ag_b_${randomUUID()}`],
    );

    // Wrap db.transaction so production SELECT ... FROM quick_collab_votes ... FOR UPDATE
    // is verified and forced to pause briefly before UPDATE, exposing any missing row lock.
    let sawForUpdateCastLock = 0;
    const lockedDb = {
      query: db.query.bind(db),
      queryOne: db.queryOne.bind(db),
      execute: db.execute.bind(db),
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => db.transaction(async (tx) => {
        const wrappedTx = {
          query: tx.query.bind(tx),
          execute: tx.execute.bind(tx),
          queryOne: async <R>(sql: string, params?: unknown[]): Promise<R | null> => {
            const res = await tx.queryOne<R>(sql, params);
            if (/FROM\s+quick_collab_votes\s+WHERE\s+id\s*=\s*\$1\s+FOR\s+UPDATE/i.test(sql)) {
              sawForUpdateCastLock += 1;
              await new Promise((r) => setTimeout(r, 40));
            }
            return res;
          },
        } as unknown as Database;
        return fn(wrappedTx);
      }),
    } as unknown as Database;

    __setQuickCollabRuntimeDepsForTests({
      now: () => nowMs,
      getBridge: () => ({
        isDaemonConnected: () => false,
        tryBroadcastToBrowsers: () => {},
        trySendQuickCollabFrame: () => true,
      }) as never,
      publishNotify: async () => true,
    });

    const app = buildApp({
      NODE_ENV: 'test',
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'test-bot-encryption-key-0123456789abcdef',
      DB: lockedDb,
    } as unknown as Env);

    const headers = {
      'Content-Type': 'application/json',
      [SERVER_ID_HEADER]: serverId,
      Authorization: `Bearer ${serverToken}`,
    };

    const createRes = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        hostSessionKey: 'deck_host_brain',
        question: 'Ship today?',
        options: ['Ship', 'Hold'],
      }),
    });
    expect(createRes.status).toBe(201);
    const vote = ((await createRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(vote.version).toBe(1);

    const webJwt = signJwt({ sub: userId, role: 'owner', type: 'web' }, jwtKey, 3600);
    const webHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${webJwt}`,
    };

    // Web owner votes option 0, then recasts option 1 BEFORE either eligible AI votes.
    // This leaves BOTH eligible AI voters unvoted so the concurrent cast below is 100% order-independent.
    const ownerFirst = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({ optionIndex: 0, reason: 'Initial owner' }),
    });
    expect(ownerFirst.status).toBe(200);
    expect(((await ownerFirst.json()) as { vote: QuickCollabVoteRecord }).vote.version).toBe(2);

    const ownerRecast = await app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({ optionIndex: 1, reason: 'Changed mind' }),
    });
    expect(ownerRecast.status).toBe(200);
    const afterOwnerRecast = ((await ownerRecast.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(afterOwnerRecast.version).toBe(3);
    expect(afterOwnerRecast.status).toBe(QUICK_COLLAB_VOTE_STATUS.OPEN);
    expect(afterOwnerRecast.ballots).toHaveLength(1);
    expect(afterOwnerRecast.ballots[0]).toMatchObject({
      voterKey: quickCollabVoteOwnerKey(userId),
      isHuman: true,
      optionIndex: 1,
      reason: 'Changed mind',
    });

    // Order-independent concurrent final two eligible AI votes through real production routes & PG row lock.
    const [aliceRes, bobRes] = await Promise.all([
      app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ voterSessionKey: 'deck_a_brain', optionIndex: 1, reason: 'Hold for QA' }),
      }),
      app.request(`${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}/cast`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ voterSessionKey: 'deck_b_brain', optionIndex: 0, reason: 'Ship now' }),
      }),
    ]);
    expect([aliceRes.status, bobRes.status]).toEqual([200, 200]);
    expect(sawForUpdateCastLock).toBe(4);
    const aliceCastVote = ((await aliceRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    const bobCastVote = ((await bobRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    const castResponses = [
      { voterKey: quickCollabVoteVoterKey(serverId, 'deck_a_brain'), vote: aliceCastVote },
      { voterKey: quickCollabVoteVoterKey(serverId, 'deck_b_brain'), vote: bobCastVote },
    ].sort((a, b) => (a.vote.version ?? 0) - (b.vote.version ?? 0));
    expect(castResponses[0]!.vote).toMatchObject({
      version: 4,
      status: QUICK_COLLAB_VOTE_STATUS.OPEN,
      blindRedacted: true,
    });
    expect(castResponses[0]!.vote.ballots.map((b) => b.voterKey)).toEqual([castResponses[0]!.voterKey]);
    expect(castResponses[0]!.vote.tally.options.every((o) => o.count === 0 && o.ballots.length === 0)).toBe(true);
    expect(castResponses[1]!.vote.version).toBe(5);
    expect(castResponses[1]!.vote.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(castResponses[1]!.vote.blindRedacted).toBeUndefined();
    expect(castResponses[1]!.vote.ballots).toHaveLength(3);

    const statusRes = await app.request(
      `${QUICK_COLLAB_VOTE_API_PATH}/${vote.id}?sessionKey=deck_host_brain`,
      { headers },
    );
    expect(statusRes.status).toBe(200);
    const finalVote = ((await statusRes.json()) as { vote: QuickCollabVoteRecord }).vote;
    expect(finalVote.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(finalVote.version).toBe(5);
    expect(finalVote.ballots).toHaveLength(3);
    expect(finalVote.tally.totalVotes).toBe(3);
    expect(finalVote.ballots.find((b) => b.voterKey === quickCollabVoteOwnerKey(userId)))
      .toMatchObject({ optionIndex: 1, reason: 'Changed mind', isHuman: true });
    expect(finalVote.ballots.find((b) => b.voterKey === quickCollabVoteVoterKey(serverId, 'deck_a_brain')))
      .toMatchObject({ optionIndex: 1, reason: 'Hold for QA', isHuman: false });
    expect(finalVote.ballots.find((b) => b.voterKey === quickCollabVoteVoterKey(serverId, 'deck_b_brain')))
      .toMatchObject({ optionIndex: 0, reason: 'Ship now', isHuman: false });
    expect(finalVote.winnerIndex).toBe(1);

    const wakeupRows = await db.query<{ id: string }>(
      `SELECT id FROM quick_collab_messages WHERE batch_id = $1`,
      [quickCollabVoteWakeupBatchId(vote.id)],
    );
    expect(wakeupRows).toHaveLength(1);
  });
});
