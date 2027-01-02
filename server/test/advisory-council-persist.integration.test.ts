/**
 * Real PostgreSQL integration test verifying `persistAdvisoryCouncilConfigOnServer`
 * binds parameterized TEXT/JSONB/BIGINT values cleanly across all 6 templates,
 * preserves unrelated `transport_config` keys, honors the stale `updatedAt` guard,
 * and atomically deletes stale `quick_collab_agents` rows for council members.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createServer, createUser, upsertDbSession } from '../src/db/queries.js';
import { randomHex } from '../src/security/crypto.js';
import {
  ADVISORY_COUNCIL_TEMPLATES,
  type AdvisoryCouncilConfig,
} from '../../shared/advisory-council.js';
import { persistAdvisoryCouncilConfigOnServer } from '../src/ws/advisory-council-rpc.js';

const tag = randomHex(4);
const USER_ID = `ac-pg-user-${tag}`;
const SERVER_ID = `ac-pg-srv-${tag}`;
const SESSION_NAME = `deck_acpg_${tag}_brain`;

let db: Database;

describe('Advisory Council persistence on real PostgreSQL', () => {
  beforeAll(async () => {
    db = createDatabase(process.env.TEST_DATABASE_URL!);
    await runMigrations(db);
    await createUser(db, USER_ID, `${USER_ID}@example.com`);
    await createServer(db, SERVER_ID, USER_ID, `ac-pg-${tag}`, `tok-${tag}`);
    await upsertDbSession(
      db,
      `sess-acpg-${tag}`,
      SERVER_ID,
      SESSION_NAME,
      `acpg_${tag}`,
      'brain',
      'claude-code-sdk',
      `/tmp/acpg-${tag}`,
      'idle',
    );
    await db.execute(
      `UPDATE sessions SET transport_config = $1::jsonb WHERE server_id = $2 AND name = $3`,
      [JSON.stringify({ mode: 'native', concurrentKey: 'kept' }), SERVER_ID, SESSION_NAME],
    );
  });

  afterAll(async () => {
    if (db) {
      await db.execute('DELETE FROM quick_collab_agents WHERE user_id = $1', [USER_ID]).catch(() => {});
      await db.execute('DELETE FROM sessions WHERE server_id = $1', [SERVER_ID]).catch(() => {});
      await db.execute('DELETE FROM servers WHERE id = $1', [SERVER_ID]).catch(() => {});
      await db.execute('DELETE FROM users WHERE id = $1', [USER_ID]).catch(() => {});
      await db.close();
    }
  });

  it('proves the legacy uncast $3 + $3::jsonb query fails in real PostgreSQL (42P08)', async () => {
    await expect(
      db.queryOne(
        `UPDATE sessions
            SET advisory_council_json = $3,
                transport_config = jsonb_set(COALESCE(transport_config, '{}'::jsonb), '{advisoryCouncil}', $3::jsonb, true)
          WHERE server_id = $1
            AND name = $2
            AND COALESCE((transport_config->'advisoryCouncil'->>'updatedAt')::bigint, 0) <= $4
          RETURNING name`,
        [SERVER_ID, SESSION_NAME, JSON.stringify({ templateId: 'lightweight_1', slots: [], updatedAt: 1 }), 1],
      ),
    ).rejects.toThrow(/inconsistent types deduced for parameter \$3/i);
  });

  it('persists all 6 Advisory Council templates sequentially without type errors', async () => {
    expect(ADVISORY_COUNCIL_TEMPLATES.length).toBe(6);
    const expectedIds = [
      'lightweight_1',
      'ops_infra_2',
      'general_3',
      'engineering_3',
      'product_growth_3',
      'executive_5',
    ];
    expect(ADVISORY_COUNCIL_TEMPLATES.map((tpl) => tpl.id)).toEqual(expectedIds);

    let updatedAt = 1_000;
    for (const tpl of ADVISORY_COUNCIL_TEMPLATES) {
      updatedAt += 100;
      const cfg: AdvisoryCouncilConfig = {
        templateId: tpl.id,
        slots: tpl.roles.map((r, idx) => ({
          slotId: r.slotId,
          roleKey: r.roleKey,
          roleLabel: r.defaultLabel,
          stance: r.defaultStance,
          agentType: idx % 2 === 0 ? 'claude-code-sdk' : 'codex-sdk',
          model: idx % 2 === 0 ? 'sonnet' : 'gpt-5',
          sessionName: `deck_sub_acpg_${tag}_${tpl.id}_${idx}`,
          adopted: false,
        })),
        updatedAt,
      };

      const res = await persistAdvisoryCouncilConfigOnServer(db, SERVER_ID, SESSION_NAME, cfg);
      expect(res).toEqual({ ok: true, cleanedCount: 0 });

      const row = await db.queryOne<{
        advisory_council_json: string | null;
        transport_config: Record<string, unknown>;
      }>(
        'SELECT advisory_council_json, transport_config FROM sessions WHERE server_id = $1 AND name = $2',
        [SERVER_ID, SESSION_NAME],
      );
      expect(row).not.toBeNull();
      expect(JSON.parse(row!.advisory_council_json!)).toEqual(cfg);
      expect(row!.transport_config.mode).toBe('native');
      expect(row!.transport_config.concurrentKey).toBe('kept');
      expect(row!.transport_config.advisoryCouncil).toEqual(cfg);
    }
  });

  it('rejects stale updatedAt snapshots without overwriting newer state and cleans stale quick_collab_agents rows', async () => {
    const newerCfg: AdvisoryCouncilConfig = {
      templateId: 'general_3',
      slots: [
        {
          slotId: 'slot_1',
          roleKey: 'architect',
          roleLabel: 'Architect',
          agentType: 'claude-code-sdk',
          model: 'sonnet',
          sessionName: `deck_sub_acpg_${tag}_cleanup`,
          adopted: true,
        },
      ],
      updatedAt: 5_000,
    };

    const staleQcId = `qc-acpg-${tag}`;
    const nowMs = Date.now();
    await db.execute(
      `INSERT INTO quick_collab_agents (
         id, user_id, host_server_id, host_session_key,
         target_server_id, target_session_key, target_kind, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $3, $5, 'sub', $6, $6)`,
      [staleQcId, USER_ID, SERVER_ID, SESSION_NAME, `deck_sub_acpg_${tag}_cleanup`, nowMs],
    );

    const applied = await persistAdvisoryCouncilConfigOnServer(db, SERVER_ID, SESSION_NAME, newerCfg);
    expect(applied).toEqual({ ok: true, cleanedCount: 1 });

    const remaining = await db.queryOne<{ id: string }>(
      'SELECT id FROM quick_collab_agents WHERE id = $1',
      [staleQcId],
    );
    expect(remaining).toBeNull();

    // Older updatedAt must be treated as stale without clobbering `newerCfg`.
    const staleRes = await persistAdvisoryCouncilConfigOnServer(db, SERVER_ID, SESSION_NAME, {
      templateId: 'lightweight_1',
      slots: [],
      updatedAt: 4_999,
    });
    expect(staleRes).toEqual({ ok: true, stale: true, cleanedCount: 0 });

    // Equal updatedAt still succeeds cleanly (matches `<= $5`).
    const equalCfg: AdvisoryCouncilConfig = {
      ...newerCfg,
      slots: newerCfg.slots.map((s) => ({ ...s, model: 'opus' })),
    };
    const equalRes = await persistAdvisoryCouncilConfigOnServer(db, SERVER_ID, SESSION_NAME, equalCfg);
    expect(equalRes).toEqual({ ok: true, cleanedCount: 0 });

    const row = await db.queryOne<{
      advisory_council_json: string | null;
      transport_config: Record<string, unknown>;
    }>(
      'SELECT advisory_council_json, transport_config FROM sessions WHERE server_id = $1 AND name = $2',
      [SERVER_ID, SESSION_NAME],
    );
    expect(JSON.parse(row!.advisory_council_json!)).toEqual(equalCfg);
    expect(row!.transport_config.advisoryCouncil).toEqual(equalCfg);
  });
});
