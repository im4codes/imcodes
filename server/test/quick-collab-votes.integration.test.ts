import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser } from '../src/db/queries.js';
import {
  QUICK_COLLAB_VOTE_STATUS,
  computeQuickCollabVoteTally,
  type QuickCollabVoteBallot,
  type QuickCollabVoteVoter,
} from '../../shared/quick-collab-votes.js';

let db: Database;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterAll(async () => {
  await db.close();
});

describe('quick_collab_votes migration 170 & concurrency (real PostgreSQL)', () => {
  it('applies migration 170 idempotently, upgrades legacy rows missing version, enforces defaults/CHECK/indexes', async () => {
    const sql = readFileSync(
      resolve(import.meta.dirname, '../src/db/migrations/170_quick_collab_votes.sql'),
      'utf8',
    );
    const userId = `u_vote_mig_${randomUUID()}`;
    await createUser(db, userId, `${userId}@example.com`, 'Vote Mig Tester');

    // Run migration twice on already-migrated schema.
    await db.execute(sql);
    await db.execute(sql);

    // Simulate legacy table lacking version column and confirm ALTER TABLE ADD COLUMN IF NOT EXISTS upgrades it.
    await db.execute('ALTER TABLE quick_collab_votes DROP COLUMN IF EXISTS version');
    await db.execute(sql);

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

    // CHECK constraint rejects invalid status.
    await expect(
      db.execute(
        `INSERT INTO quick_collab_votes (
           id, user_id, host_server_id, host_session_key,
           question, options_json, eligible_voters_json, status, created_at
         ) VALUES ($1, $2, 'srv_1', 'deck_proj_brain', 'Q?', '["A","B"]', '[]', 'bogus', $3)`,
        [`qcv_bad_${randomUUID()}`, userId, Date.now()],
      ),
    ).rejects.toThrow();

    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'quick_collab_votes' ORDER BY indexname`,
    );
    expect(indexes.map((r) => r.indexname)).toEqual([
      'idx_quick_collab_votes_host_created',
      'idx_quick_collab_votes_thread',
      'quick_collab_votes_pkey',
    ]);
  });

  it('serializes concurrent SELECT ... FOR UPDATE ballot casts without losing votes and increments version monotonically', async () => {
    const userId = `u_vote_conc_${randomUUID()}`;
    await createUser(db, userId, `${userId}@example.com`, 'Vote Concurrency Tester');
    const voteId = `qcv_conc_${randomUUID()}`;
    const options = ['Alpha', 'Beta'];
    const eligibleVoters: QuickCollabVoteVoter[] = [
      { voterKey: 'srv_1/deck_a', serverId: 'srv_1', sessionKey: 'deck_a', alias: 'A', isHuman: false },
      { voterKey: 'srv_1/deck_b', serverId: 'srv_1', sessionKey: 'deck_b', alias: 'B', isHuman: false },
    ];
    await db.execute(
      `INSERT INTO quick_collab_votes (
         id, user_id, host_server_id, host_session_key,
         question, options_json, eligible_voters_json, ballots_json, status, version, created_at
       ) VALUES ($1, $2, 'srv_1', 'deck_proj_brain', 'Pick?', $3, $4, '[]', 'open', 1, $5)`,
      [voteId, userId, JSON.stringify(options), JSON.stringify(eligibleVoters), Date.now()],
    );

    const castBallotTx = async (ballot: QuickCollabVoteBallot) => db.transaction(async (tx) => {
      const row = await tx.queryOne<{
        ballots_json: string;
        status: 'open' | 'closed';
        version: string | number;
      }>('SELECT ballots_json, status, version FROM quick_collab_votes WHERE id = $1 FOR UPDATE', [voteId]);
      // Force overlap if FOR UPDATE were missing.
      await new Promise((r) => setTimeout(r, 40));
      const existing = JSON.parse(row!.ballots_json) as QuickCollabVoteBallot[];
      const next = [...existing.filter((b) => b.voterKey !== ballot.voterKey), ballot];
      const openTally = computeQuickCollabVoteTally(options, next, eligibleVoters, QUICK_COLLAB_VOTE_STATUS.OPEN);
      const nextStatus = openTally.allEligibleVoted ? QUICK_COLLAB_VOTE_STATUS.CLOSED : QUICK_COLLAB_VOTE_STATUS.OPEN;
      const finalTally = computeQuickCollabVoteTally(options, next, eligibleVoters, nextStatus);
      await tx.execute(
        `UPDATE quick_collab_votes
            SET ballots_json = $1, status = $2, winner_index = $3, closed_at = $4, version = version + 1
          WHERE id = $5`,
        [JSON.stringify(next), nextStatus, nextStatus === 'closed' ? finalTally.winnerIndex : null, nextStatus === 'closed' ? ballot.votedAt : null, voteId],
      );
    });

    await Promise.all([
      castBallotTx({ voterKey: 'srv_1/deck_a', alias: 'A', optionIndex: 0, isHuman: false, votedAt: 1000 }),
      castBallotTx({ voterKey: 'srv_1/deck_b', alias: 'B', optionIndex: 1, isHuman: false, votedAt: 1001 }),
    ]);

    const finalRow = await db.queryOne<{
      ballots_json: string;
      status: string;
      version: string | number;
    }>('SELECT ballots_json, status, version FROM quick_collab_votes WHERE id = $1', [voteId]);
    const finalBallots = JSON.parse(finalRow!.ballots_json) as QuickCollabVoteBallot[];
    expect(finalBallots).toHaveLength(2);
    expect(finalRow!.status).toBe(QUICK_COLLAB_VOTE_STATUS.CLOSED);
    expect(Number(finalRow!.version)).toBe(3);
  });
});
