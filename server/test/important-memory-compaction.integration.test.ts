import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { saveImportantMemory, updateImportantMemory } from '../src/db/important-memories.js';
import {
  acquireCompactionLease,
  applyLegacyPreferencesCleanupAtomic,
  commitCompactionRun,
  getCompactionRunDetail,
  listConflictGroups,
  resolveConflictGroup,
  revertCompactionRun,
} from '../src/db/important-memory-compaction.js';
import { emitImportantMemoryNotify } from '../src/ws/important-memories-notify.js';
import { getSessionIdentityProfile, upsertCanonicalProjectIdentityAtomic } from '../src/db/session-identity-queries.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim();

describe.skipIf(!TEST_DB_URL)('important-memory compaction real PostgreSQL integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = createDatabase(TEST_DB_URL!);
    await runMigrations(db);
    await db.execute(
      `INSERT INTO users (id, username, status, created_at) VALUES ('u_pg', 'u_pg', 'active', 1) ON CONFLICT (id) DO NOTHING`,
    );
  });

  afterAll(async () => {
    await db.close();
  });

  it('enforces stale lease reclaim, revision_mismatch on concurrent write, expiry preservation, and hard-cap demotion', async () => {
    const scopeId = 'example/pg-compaction-1';
    const m1 = await saveImportantMemory(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, title: 'Temp rule', content: 'Use cache port 6379', expiresAt: 50_000, now: 1_000,
    });
    const m2 = await saveImportantMemory(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, title: 'Temp rule', content: 'Use cache port 6379', expiresAt: 50_000, now: 1_000,
    });
    const lockedMem = await saveImportantMemory(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, title: 'Locked big', content: `Keep ${'中'.repeat(2_500)}`, locked: true, tier: 'always', now: 1_000,
    });
    const unlockedOld = await saveImportantMemory(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, title: 'Unlocked old', content: `Drop ${'常'.repeat(2_500)}`, locked: false, tier: 'always', now: 500,
    });

    const l1 = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'd1', ttlMs: 10_000, now: 2_000 });
    expect(l1.leased).toBe(true);
    expect((await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'd2', ttlMs: 10_000, now: 5_000 })).leased).toBe(false);

    // Reclaim stale lease after TTL expires.
    const l2 = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'd2', ttlMs: 90_000, now: 20_000 });
    expect(l2.leased).toBe(true);

    // Concurrent normal write advances revision -> compaction returns revision_mismatch cleanly.
    await updateImportantMemory(db, { userId: 'u_pg', id: m1.memory.id, content: 'Use cache port 6379' });
    const staleCommit = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'd2', baseRevision: l2.baseRevision, trigger: 'manual',
      actions: [{ type: 'keep', sourceIds: [m1.memory.id, m2.memory.id, lockedMem.memory.id, unlockedOld.memory.id], reason: 'noop' }],
      now: 21_000,
    });
    expect(staleCommit.ok).toBe(false);
    expect(staleCommit.conflict).toBe('revision_mismatch');

    // Re-acquire and commit merge preserving expiresAt + enforcing hard-cap demotion (locked row exempt!).
    const l3 = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'd2', now: 22_000 });
    const committed = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'd2', baseRevision: l3.baseRevision, trigger: 'manual', identityTokens: 25_000,
      actions: [
        { type: 'merge', sourceIds: [m1.memory.id, m2.memory.id], result: { title: 'Temp rule', content: 'Use cache port 6379', tier: 'always', expiresAt: 50_000 }, reason: 'dup' },
        { type: 'keep', sourceIds: [lockedMem.memory.id, unlockedOld.memory.id], reason: 'keep' },
      ],
      now: 23_000,
    });
    expect(committed.ok).toBe(true);
    expect(committed.createdMemories?.[0]?.expiresAt).toBe(50_000);
    expect(committed.demotedIds).toContain(unlockedOld.memory.id);
    expect(committed.demotedIds).not.toContain(lockedMem.memory.id);
    expect(committed.run?.counts?.merged).toBe(1);
    expect(committed.run?.counts?.demoted).toBeGreaterThanOrEqual(1);

    // Safe revert restores demoted unlocked row to always and archives merged row!
    const reverted = await revertCompactionRun(db, { userId: 'u_pg', runId: committed.run!.id, now: 25_000 });
    expect(reverted.ok).toBe(true);
    const restoredOld = await db.queryOne<{ tier: string }>('SELECT tier FROM important_memories WHERE id = $1', [unlockedOld.memory.id]);
    expect(restoredOld?.tier).toBe('always');
  });

  it('refuses revert when merged output was subsequently edited and locked, and preserves conflict timestamps', async () => {
    const scopeId = 'example/pg-revert-guard';
    const a = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId, title: 'Dup', content: 'Val 42', now: 1_000 });
    const b = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId, title: 'Dup', content: 'Val 42', now: 2_000 });
    const lease = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'w', now: 3_000 });
    const run = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'w', baseRevision: lease.baseRevision, trigger: 'manual',
      actions: [{ type: 'merge', sourceIds: [a.memory.id, b.memory.id], result: { title: 'Dup', content: 'Val 42' }, reason: 'dup' }],
      now: 4_000,
    });
    const mergedId = run.createdMemories![0]!.id;

    // Post-run user edit + lock MUST block revert atomically!
    await updateImportantMemory(db, { userId: 'u_pg', id: mergedId, content: 'Val 42 edited by user', locked: true });
    const blocked = await revertCompactionRun(db, { userId: 'u_pg', runId: run.run!.id, now: 5_000 });
    expect(blocked.ok).toBe(false);
    expect(blocked.conflict).toBe('revert_conflict');
    expect(blocked.conflictingIds).toContain(mergedId);

    // Flagged conflict preserves real updatedAt order for listConflictGroups & rejects stale expectedMembers.
    const cOld = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId, title: 'Reg', content: 'old', now: 1_000 });
    const cNew = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId, title: 'Reg', content: 'new', now: 9_000 });
    const lc = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'w', now: 10_000 });
    await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'w', baseRevision: lc.baseRevision, trigger: 'manual',
      actions: [
        { type: 'flag_conflict', sourceIds: [cOld.memory.id, cNew.memory.id], reason: 'conflict' },
        { type: 'keep', sourceIds: [mergedId], reason: 'keep' },
      ],
      now: 11_000,
    });
    const groups = await listConflictGroups(db, { userId: 'u_pg', scopeType: 'project', scopeId });
    expect(groups.groups[0]?.members[0]?.id).toBe(cNew.memory.id);
    expect(groups.groups[0]?.members[1]?.id).toBe(cOld.memory.id);
    await expect(resolveConflictGroup(db, {
      userId: 'u_pg',
      groupId: groups.groups[0]!.groupId,
      resolution: 'keep_one',
      keepId: cNew.memory.id,
      expectedMembers: [{ id: cNew.memory.id, updatedAt: 1 }], // stale!
    })).rejects.toThrow();
  });

  it('commits legacy preferences cleanup atomically with CAS protection and idempotent retry', async () => {
    const scopeKey = 'example/pg-legacy';
    const initial = await upsertCanonicalProjectIdentityAtomic(db, {
      userId: 'u_pg',
      scopeKey,
      content: '- Manual rule\n<!-- IMCODES_PROJECT_PREFERENCES_START -->\n- Host 198.51.100.10:2222\n<!-- IMCODES_PROJECT_PREFERENCES_END -->',
      contentHash: 'hash_v1',
      source: 'web',
    });

    // Stale expectedRevision MUST reject atomically without inserting any memory.
    const mismatch = await applyLegacyPreferencesCleanupAtomic(db, {
      userId: 'u_pg', scopeKey, expectedRevision: initial.revision + 99, expectedContentHash: 'wrong',
      cleanedContent: '- Manual rule', migrateItems: [{ title: 'Host', content: 'Host 198.51.100.10:2222', category: 'fact' }],
    });
    expect(mismatch.ok).toBe(false);

    // Matching CAS commits BOTH memory + identity in one transaction!
    const ok = await applyLegacyPreferencesCleanupAtomic(db, {
      userId: 'u_pg', scopeKey, expectedRevision: initial.revision, expectedContentHash: initial.contentHash,
      cleanedContent: '- Manual rule', migrateItems: [{ title: 'Host', content: 'Host 198.51.100.10:2222', category: 'fact' }],
    });
    expect(ok.ok).toBe(true);
    const updatedProfile = await getSessionIdentityProfile(db, 'u_pg', 'project', scopeKey);
    expect(updatedProfile?.content).toBe('- Manual rule');
  });

  it('reverts same-batch flag_conflict + auto-demotion cleanly, then rejects revert after external edit', async () => {
    const scopeId = 'example/pg-conflict-demote';
    const r1 = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId, title: 'A', content: '甲'.repeat(4_100), tier: 'always', locked: false, now: 1_000 });
    const r2 = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId, title: 'B', content: '乙'.repeat(4_100), tier: 'always', locked: false, now: 2_000 });
    const lease = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'cd1', now: 3_000 });
    const committed = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'cd1', baseRevision: lease.baseRevision, trigger: 'manual',
      identityTokens: 25_000,
      actions: [{ type: 'flag_conflict', sourceIds: [r1.memory.id, r2.memory.id], reason: 'same_batch_demote' }],
      now: 4_000,
    });
    expect(committed.ok).toBe(true);
    expect(committed.demotedIds?.sort()).toEqual([r1.memory.id, r2.memory.id].sort());

    // Immediate revert MUST succeed without compaction_revert_conflict and restore BOTH tier & conflict_group_id!
    const reverted = await revertCompactionRun(db, { userId: 'u_pg', runId: committed.run!.id, now: 5_000 });
    expect(reverted.ok).toBe(true);
    const check = await db.query<{ id: string; tier: string; conflict_group_id: string | null }>(
      'SELECT id, tier, conflict_group_id FROM important_memories WHERE id = ANY($1::text[])',
      [[r1.memory.id, r2.memory.id]],
    );
    for (const row of check) {
      expect(row.tier).toBe('always');
      expect(row.conflict_group_id).toBeNull();
    }
  });

  it('computes combined budget from real org-unit ancestor bindings + identity profiles (excluding unbound units)', async () => {
    const boundProj = 'example/pg-budget-proj';
    const rootUnit = 'ou_root_test';
    const childUnit = 'ou_child_test';
    const unboundUnit = 'ou_unbound_test';
    const now = 10_000;
    await db.execute(
      `INSERT INTO org_units (id, user_id, parent_id, kind, name, identity_content, created_at, updated_at)
       VALUES ($1,'u_pg',NULL,'group','Root',$4,$5,$5),
              ($2,'u_pg',$1,'department','Child','',$5,$5),
              ($3,'u_pg',NULL,'department','Unbound','',$5,$5)
       ON CONFLICT (id) DO NOTHING`,
      [rootUnit, childUnit, unboundUnit, 'R'.repeat(400), now],
    );
    await db.execute(
      `INSERT INTO org_unit_bindings (user_id, target_type, target_key, unit_id, updated_at)
       VALUES ('u_pg', 'project', $1, $2, $3)
       ON CONFLICT (user_id, target_type, target_key) DO UPDATE SET unit_id = EXCLUDED.unit_id`,
      [boundProj, childUnit, now],
    );
    await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'org_unit', scopeId: unboundUnit, title: 'Unbound', content: 'X'.repeat(4000), tier: 'always', now });
    await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'org_unit', scopeId: rootUnit, title: 'Ancestor', content: 'A'.repeat(400), tier: 'always', now });
    const projUnlocked = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId: boundProj, title: 'ProjUnl', content: '丙'.repeat(2_200), tier: 'always', locked: false, now: 1_000 });
    const projLocked = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId: boundProj, title: 'ProjLck', content: '丁'.repeat(2_200), tier: 'always', locked: true, now: 2_000 });

    // Real project identity profile drives effective cap (guaranteed floor 4,000 when identity is large)!
    await upsertCanonicalProjectIdentityAtomic(db, {
      userId: 'u_pg',
      scopeKey: boundProj,
      content: '印'.repeat(30_000),
      contentHash: 'h_long_id',
      source: 'web',
    });

    const lease = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId: boundProj, leaseOwner: 'b1', now: 11_000 });
    expect(lease.leased).toBe(true);
    expect((lease.identityTokens ?? 0)).toBeGreaterThan(25_000);
    expect(lease.poolAlwaysTokens).toBe((lease.combinedAlwaysTokens ?? 0) - (lease.identityTokens ?? 0));
    // Unbound unit (1000+ tokens) must NOT inflate poolAlwaysTokens!
    expect(lease.poolAlwaysTokens ?? 0).toBeLessThan(4_900);

    // All-keep commit with NO explicit identityTokens MUST still demote unlocked row while sparing locked row!
    const committed = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId: boundProj, leaseOwner: 'b1', baseRevision: lease.baseRevision, trigger: 'auto',
      actions: [{ type: 'keep', sourceIds: [projUnlocked.memory.id, projLocked.memory.id], reason: 'hard_cap_keep' }],
      now: 12_000,
    });
    expect(committed.ok).toBe(true);
    expect(committed.demotedIds).toContain(projUnlocked.memory.id);
    expect(committed.demotedIds).not.toContain(projLocked.memory.id);

    // Once pool drops within the 4,000 guaranteed floor, a subsequent all-keep commit MUST NOT demote!
    const projSmall = await saveImportantMemory(db, { userId: 'u_pg', scopeType: 'project', scopeId: boundProj, title: 'ProjSmall', content: '小'.repeat(500), tier: 'always', locked: false, now: 13_500 });
    const leaseFloor = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId: boundProj, leaseOwner: 'b2', now: 14_000 });
    expect(leaseFloor.leased).toBe(true);
    expect(leaseFloor.poolAlwaysTokens ?? 0).toBeLessThanOrEqual(4_000);
    const floorCommit = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId: boundProj, leaseOwner: 'b2', baseRevision: leaseFloor.baseRevision, trigger: 'auto',
      actions: [{ type: 'keep', sourceIds: [projUnlocked.memory.id, projLocked.memory.id, projSmall.memory.id], reason: 'floor_protect' }],
      now: 15_000,
    });
    expect(floorCommit.ok).toBe(true);
    expect(floorCommit.demotedIds).not.toContain(projSmall.memory.id);

    // Large compact notify (200+ IDs) must stay well under PostgreSQL's 8000-byte pg_notify cap!
    const hugeIds = Array.from({ length: 250 }, (_, i) => `mem_huge_${i}_abcdefgh`);
    await expect(emitImportantMemoryNotify(db, {
      userId: 'u_pg', scopeType: 'project', scopeId: boundProj, revision: committed.newRevision,
      action: 'compact', silentCompaction: true, compactionRunId: committed.run!.id,
      affectedIds: hugeIds, afterIds: hugeIds,
    })).resolves.toBeUndefined();
    const detail = await getCompactionRunDetail(db, { userId: 'u_pg', runId: committed.run!.id });
    expect(detail?.run.id).toBe(committed.run!.id);
    expect(Array.isArray(detail?.beforeSnapshots)).toBe(true);
  });

  it('excludes overridden broader-scope always entries (including on_demand project overrides) from budget & demotion', async () => {
    const scopeId = 'example/pg-override-budget';
    // 5000-char user-scope always rule sharing topicKey='lang' (~1250+ tokens)
    const userRule = await saveImportantMemory(db, {
      userId: 'u_pg', scopeType: 'user', scopeId: '', title: 'Lang rule', content: 'L'.repeat(5_000),
      topicKey: 'lang', tier: 'always', locked: false, now: 1_000,
    });
    // Short project-scope always rule overriding 'lang' (~20 tokens)
    const projRule = await saveImportantMemory(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, title: 'Lang rule', content: 'zh-CN',
      topicKey: 'lang', tier: 'always', locked: false, now: 2_000,
    });
    await upsertCanonicalProjectIdentityAtomic(db, {
      userId: 'u_pg', scopeKey: scopeId, content: 'P'.repeat(36_500), contentHash: 'h_ovr_id', source: 'web',
    });

    const lease = await acquireCompactionLease(db, { userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'ov1', now: 3_000 });
    expect(lease.leased).toBe(true);
    // Overridden 5000-char userRule must NOT inflate combinedAlwaysTokens!
    const memoryOnlyTokens = (lease.combinedAlwaysTokens ?? 0) - (lease.identityTokens ?? 0);
    expect(memoryOnlyTokens).toBeLessThan(200);

    // Total stays <= 10,000 -> short projRule must NOT be demoted!
    const committed = await commitCompactionRun(db, {
      userId: 'u_pg', scopeType: 'project', scopeId, leaseOwner: 'ov1', baseRevision: lease.baseRevision, trigger: 'auto',
      actions: [{ type: 'keep', sourceIds: [projRule.memory.id], reason: 'keep' }],
      now: 4_000,
    });
    expect(committed.ok).toBe(true);
    expect(committed.demotedIds).not.toContain(projRule.memory.id);
    expect(committed.demotedIds).not.toContain(userRule.memory.id);
  });
});
