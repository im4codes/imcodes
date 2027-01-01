import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser } from '../src/db/queries.js';
import { randomHex } from '../src/security/crypto.js';
import {
  deleteImportantMemory,
  importLegacyObservations,
  listImportantMemories,
  restoreImportantMemory,
  saveImportantMemory,
  updateImportantMemory,
} from '../src/db/important-memories.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim();

describe.skipIf(!TEST_DB_URL)('important memories real PostgreSQL integration', () => {
  let db: Database;
  const runSuffix = randomHex(6);
  const ownerId = `imem_u1_${runSuffix}`;
  const otherUserId = `imem_u2_${runSuffix}`;
  const ouRootId = `imem_ou_root_${runSuffix}`;
  const ouEngId = `imem_ou_eng_${runSuffix}`;
  const ouSalesId = `imem_ou_sales_${runSuffix}`;
  const docOwnId = `imem_doc_own_${runSuffix}`;
  const docPrivOtherId = `imem_doc_priv_${runSuffix}`;
  const repoConc = `repo/conc_${runSuffix}`;
  const repoPatch = `repo/patch_${runSuffix}`;
  const repoAcl = `repo/acl_${runSuffix}`;
  const repoLegacy = `repo/legacy_${runSuffix}`;
  const repoCompat = `repo/compat_${runSuffix}`;

  beforeAll(async () => {
    db = createDatabase(TEST_DB_URL!);
    // Always run the full real migration chain so the shared testcontainer schema stays intact.
    await runMigrations(db);

    const migPath = fileURLToPath(new URL('../src/db/migrations/191_important_memories.sql', import.meta.url));
    const migSql = readFileSync(migPath, 'utf8');
    // Verify migration 191 is safely idempotent when re-executed statement by statement.
    const execStatements = async () => {
      const cleaned = migSql
        .replace(/^--.*$/gm, '')
        .trim();
      const parts: string[] = [];
      let buf = '';
      let inDollar = false;
      for (const line of cleaned.split('\n')) {
        buf += line + '\n';
        const dollarCount = (line.match(/\$\$/g) || []).length;
        if (dollarCount % 2 === 1) inDollar = !inDollar;
        if (!inDollar && line.trim().endsWith(';')) {
          const stmt = buf.trim().replace(/;$/, '');
          if (stmt) parts.push(stmt);
          buf = '';
        }
      }
      for (const stmt of parts) {
        await db.execute(stmt);
      }
    };
    await execStatements();
    await execStatements();

    const now = Date.now();
    await createUser(db, ownerId, `imem-owner-${runSuffix}`);
    await createUser(db, otherUserId, `imem-other-${runSuffix}`);
    await db.execute(
      `INSERT INTO org_units (id, user_id, parent_id, kind, name, created_at, updated_at) VALUES
        ($1, $2, NULL, 'group', 'Root', $5, $5),
        ($3, $2, $1, 'department', 'Eng', $5, $5),
        ($4, $2, $1, 'department', 'Sales', $5, $5)
      ON CONFLICT DO NOTHING`,
      [ouRootId, ownerId, ouEngId, ouSalesId, now],
    );
    await db.execute(
      `INSERT INTO cloud_docs (id, user_id, name, ext, mime_type, size_bytes, content_sha256, storage_key, doc_version, created_at, updated_at) VALUES
        ($1, $2, 'own.md', 'md', 'text/markdown', 10, 'sha_v2', $5, 2, $7, $7),
        ($3, $4, 'secret.md', 'md', 'text/markdown', 10, 'sha_v5', $6, 5, $7, $7)
      ON CONFLICT DO NOTHING`,
      [docOwnId, ownerId, docPrivOtherId, otherUserId, `imem/${docOwnId}.md`, `imem/${docPrivOtherId}.md`, now],
    );
  });

  afterAll(async () => {
    await db?.close();
  });

  it('serializes concurrent same-topic saves into exactly one active row and complete superseded chain', async () => {
    const writes = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        saveImportantMemory(db, {
          userId: ownerId,
          scopeType: 'project',
          scopeId: repoConc,
          topicKey: 'deploy.region',
          title: `Region v${n}`,
          content: `Use region ${n}`,
          tier: 'always',
        }),
      ),
    );
    expect(writes).toHaveLength(5);

    const active = await db.query<{ id: string; superseded_by_id: string | null }>(
      `SELECT id, superseded_by_id FROM important_memories
        WHERE user_id = $1 AND scope_type = 'project' AND scope_id = $2 AND topic_key = 'deploy.region' AND status = 'active'`,
      [ownerId, repoConc],
    );
    const superseded = await db.query<{ id: string; superseded_by_id: string | null }>(
      `SELECT id, superseded_by_id FROM important_memories
        WHERE user_id = $1 AND scope_type = 'project' AND scope_id = $2 AND topic_key = 'deploy.region' AND status = 'superseded'`,
      [ownerId, repoConc],
    );
    expect(active).toHaveLength(1);
    expect(superseded).toHaveLength(4);
    expect(superseded.every((r) => Boolean(r.superseded_by_id))).toBe(true);
  });

  it('preserves concurrent partial PATCH updates (lock + content) via SELECT FOR UPDATE', async () => {
    const created = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'project',
      scopeId: repoPatch,
      title: 'Initial',
      content: 'Old body',
      locked: false,
    });
    await Promise.all([
      updateImportantMemory(db, { userId: ownerId, id: created.memory.id, locked: true }),
      updateImportantMemory(db, { userId: ownerId, id: created.memory.id, content: 'New body' }),
    ]);
    const row = await db.queryOne<{ locked: boolean; content: string }>(
      `SELECT locked, content FROM important_memories WHERE id = $1`,
      [created.memory.id],
    );
    expect(row?.locked).toBe(true);
    expect(row?.content).toBe('New body');
  });

  it('handles cross-scope replacesIds, scope promotion, delete/restore, expiry, org ancestors, and ACL-safe sourceDocUpdated', async () => {
    const orgMem = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'org_unit',
      scopeId: ouRootId,
      topicKey: 'style',
      title: 'Root style',
      content: 'Root rule',
    });
    await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'org_unit',
      scopeId: ouSalesId,
      topicKey: 'sales-only',
      title: 'Sales sibling',
      content: 'Must not leak to Eng',
    });
    const engInherited = await listImportantMemories(db, {
      userId: ownerId,
      scopeType: 'org_unit',
      scopeId: ouEngId,
      includeInherited: true,
      orgUnitIds: [ouEngId, ouSalesId], // Deliberately spoof sibling; DB tree must exclude Sales!
    });
    expect(engInherited.memories.map((m) => m.title)).toContain('Root style');
    expect(engInherited.memories.map((m) => m.title)).not.toContain('Sales sibling');

    // Cross-scope replacesIds bumps BOTH project and org_unit revisions.
    const projReplace = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'project',
      scopeId: repoAcl,
      title: 'Doc-backed rule',
      content: 'Follow own.md',
      sourceDocId: docOwnId,
      sourceDocVersion: 1,
      sourceDocSha256: 'sha_v1',
      replacesIds: [orgMem.memory.id],
    });
    expect(projReplace.supersededIds).toContain(orgMem.memory.id);
    expect(projReplace.affectedScopes.length).toBe(2);
    expect(projReplace.memory.sourceDocUpdated).toBe(true);

    // Inaccessible doc owned by otherUserId must NEVER set sourceDocUpdated=true.
    const privDocMem = await saveImportantMemory(db, {
      userId: ownerId,
      actorUserId: ownerId,
      scopeType: 'project',
      scopeId: repoAcl,
      title: 'Secret doc ref',
      content: 'No leak',
      sourceDocId: docPrivOtherId,
      sourceDocVersion: 1,
      sourceDocSha256: 'sha_old',
    });
    expect(privDocMem.memory.sourceDocUpdated).toBeUndefined();

    // Expired always item auto-demotes to on_demand.
    const expired = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'project',
      scopeId: repoAcl,
      title: 'Temp always',
      content: 'Should demote',
      tier: 'always',
      expiresAt: Date.now() - 10_000,
    });
    expect(expired.memory.tier).toBe('on_demand');

    // Soft delete -> restore succeeds and preserves data.
    const deleted = await deleteImportantMemory(db, { userId: ownerId, id: projReplace.memory.id });
    expect(deleted.memory?.status).toBe('trashed');
    const restored = await restoreImportantMemory(db, { userId: ownerId, id: projReplace.memory.id });
    expect(restored.memory.status).toBe('active');
  });

  it('imports legacy observations losslessly (>8000 chars), distinguishes duplicates vs rejected, and stays idempotent', async () => {
    const longContent = 'A'.repeat(12_000);
    const res1 = await importLegacyObservations(db, {
      userId: ownerId,
      items: [
        { legacySourceId: `obs:long-${runSuffix}`, projectKey: repoLegacy, title: 'Long note', content: longContent, category: 'fact' },
        { legacySourceId: `obs:bad-${runSuffix}`, projectKey: '', title: 'Bad', content: 'Missing projectKey' },
      ],
    });
    expect(res1.imported).toBe(1);
    expect(res1.duplicates).toBe(0);
    expect(res1.rejected).toBe(1);
    expect(res1.affectedScopes).toEqual([repoLegacy]);

    const stored = await db.queryOne<{ content: string; tier: string }>(
      `SELECT content, tier FROM important_memories WHERE user_id = $1 AND legacy_source_id = $2`,
      [ownerId, `obs:long-${runSuffix}`],
    );
    expect(stored?.content.length).toBe(12_000);
    expect(stored?.tier).toBe('on_demand');

    const res2 = await importLegacyObservations(db, {
      userId: ownerId,
      items: [
        { legacySourceId: `obs:long-${runSuffix}`, projectKey: repoLegacy, title: 'Long note', content: longContent, category: 'fact' },
      ],
    });
    expect(res2.imported).toBe(0);
    expect(res2.duplicates).toBe(1);
    expect(res2.rejected).toBe(0);
  });

  it('supersedes prior legacy_source_id entries atomically on replacesLegacySourceIds and deduplicates retries', async () => {
    const legacyA = `obs:compat-a-${runSuffix}`;
    const legacyB = `obs:compat-b-${runSuffix}`;
    const first = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'project',
      scopeId: repoCompat,
      title: 'Legacy A',
      content: 'Old observation A',
      tier: 'on_demand',
      legacySourceId: legacyA,
    });
    expect(first.memory.status).toBe('active');

    // Retry with same legacySourceId returns the existing active row idempotently.
    const retryA = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'project',
      scopeId: repoCompat,
      title: 'Legacy A retry',
      content: 'Old observation A',
      tier: 'on_demand',
      legacySourceId: legacyA,
    });
    expect(retryA.memory.id).toBe(first.memory.id);
    expect(retryA.supersededIds).toEqual([]);

    // Save B replacing obs:compat-a -> only B remains active.
    const second = await saveImportantMemory(db, {
      userId: ownerId,
      scopeType: 'project',
      scopeId: repoCompat,
      title: 'Legacy B',
      content: 'New observation B',
      tier: 'on_demand',
      legacySourceId: legacyB,
      replacesLegacySourceIds: [legacyA],
    });
    expect(second.supersededIds).toContain(first.memory.id);

    const activeRows = await db.query<{ id: string }>(
      `SELECT id FROM important_memories WHERE user_id = $1 AND scope_type = 'project' AND scope_id = $2 AND status = 'active'`,
      [ownerId, repoCompat],
    );
    expect(activeRows.map((r) => r.id)).toEqual([second.memory.id]);
  });
});
