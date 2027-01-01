import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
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

  beforeAll(async () => {
    db = createDatabase(TEST_DB_URL!);
    // Minimal prerequisite tables used by ACL & org-unit ancestor checks.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        username TEXT NOT NULL DEFAULT 'u',
        display_name TEXT
      );
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_members (
        team_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        PRIMARY KEY (team_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS cloud_doc_folders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        parent_id TEXT,
        name TEXT NOT NULL,
        ai_index_mode TEXT NOT NULL DEFAULT 'auto',
        created_at BIGINT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS cloud_docs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        folder_id TEXT,
        name TEXT NOT NULL,
        ext TEXT NOT NULL DEFAULT 'md',
        mime_type TEXT NOT NULL DEFAULT 'text/markdown',
        size_bytes BIGINT NOT NULL DEFAULT 0,
        content_sha256 TEXT NOT NULL DEFAULT 'sha_v1',
        storage_key TEXT NOT NULL DEFAULT 'k1',
        doc_version INTEGER NOT NULL DEFAULT 1,
        save_seq BIGINT NOT NULL DEFAULT 0,
        write_lease_token TEXT,
        write_lease_epoch BIGINT NOT NULL DEFAULT 0,
        write_lease_expires_at BIGINT,
        ai_index_mode TEXT NOT NULL DEFAULT 'auto',
        ai_summary TEXT NOT NULL DEFAULT '',
        ai_summary_source TEXT NOT NULL DEFAULT 'none',
        ai_summary_content_sha256 TEXT,
        ai_summary_claimed_sha256 TEXT,
        ai_summary_claimed_at BIGINT,
        ai_summary_claim_token TEXT,
        ai_summary_error TEXT,
        created_at BIGINT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL DEFAULT 1,
        last_opened_at BIGINT
      );
      CREATE TABLE IF NOT EXISTS cloud_doc_shares (
        id TEXT PRIMARY KEY,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        share_mode TEXT NOT NULL,
        target_team_id TEXT,
        target_user_id TEXT,
        role TEXT NOT NULL DEFAULT 'viewer',
        allow_download BOOLEAN NOT NULL DEFAULT TRUE,
        created_by TEXT NOT NULL,
        created_at BIGINT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL DEFAULT 1,
        revoked_at BIGINT
      );
      CREATE TABLE IF NOT EXISTS org_unit_state (
        user_id TEXT PRIMARY KEY,
        version BIGINT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS org_units (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        parent_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        icon TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        head_server_id TEXT,
        head_session_key TEXT,
        identity_content TEXT NOT NULL DEFAULT '',
        identity_hash TEXT NOT NULL DEFAULT '',
        identity_revision BIGINT NOT NULL DEFAULT 1,
        created_at BIGINT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS org_unit_bindings (
        user_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_key TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        created_at BIGINT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL DEFAULT 1,
        PRIMARY KEY (user_id, target_type, target_key)
      );
    `);

    const migPath = resolve(import.meta.dirname, '../src/db/migrations/191_important_memories.sql');
    const migSql = readFileSync(migPath, 'utf8');
    // Execute migration statements individually (non-transactional CONCURRENTLY indexes).
    const execStatements = async () => {
      const cleaned = migSql
        .replace(/^--.*$/gm, '')
        .trim();
      // Keep DO $$ ... $$; intact.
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
    // Verify migration is safely idempotent on retry!
    await execStatements();
    await execStatements();

    await db.execute(`INSERT INTO users (id, status, username) VALUES ('u1', 'active', 'owner'), ('u2', 'active', 'other') ON CONFLICT DO NOTHING`);
    await db.execute(`
      INSERT INTO org_units (id, user_id, parent_id, kind, name) VALUES
        ('ou-root', 'u1', NULL, 'group', 'Root'),
        ('ou-eng', 'u1', 'ou-root', 'department', 'Eng'),
        ('ou-sales', 'u1', 'ou-root', 'department', 'Sales')
      ON CONFLICT DO NOTHING
    `);
    await db.execute(`
      INSERT INTO cloud_docs (id, user_id, name, doc_version, content_sha256) VALUES
        ('doc-own', 'u1', 'own.md', 2, 'sha_v2'),
        ('doc-priv-other', 'u2', 'secret.md', 5, 'sha_v5')
      ON CONFLICT DO NOTHING
    `);
  });

  afterAll(async () => {
    await db?.close();
  });

  it('serializes concurrent same-topic saves into exactly one active row and complete superseded chain', async () => {
    const writes = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        saveImportantMemory(db, {
          userId: 'u1',
          scopeType: 'project',
          scopeId: 'repo/conc',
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
        WHERE user_id = 'u1' AND scope_type = 'project' AND scope_id = 'repo/conc' AND topic_key = 'deploy.region' AND status = 'active'`,
    );
    const superseded = await db.query<{ id: string; superseded_by_id: string | null }>(
      `SELECT id, superseded_by_id FROM important_memories
        WHERE user_id = 'u1' AND scope_type = 'project' AND scope_id = 'repo/conc' AND topic_key = 'deploy.region' AND status = 'superseded'`,
    );
    expect(active).toHaveLength(1);
    expect(superseded).toHaveLength(4);
    expect(superseded.every((r) => Boolean(r.superseded_by_id))).toBe(true);
  });

  it('preserves concurrent partial PATCH updates (lock + content) via SELECT FOR UPDATE', async () => {
    const created = await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/patch',
      title: 'Initial',
      content: 'Old body',
      locked: false,
    });
    await Promise.all([
      updateImportantMemory(db, { userId: 'u1', id: created.memory.id, locked: true }),
      updateImportantMemory(db, { userId: 'u1', id: created.memory.id, content: 'New body' }),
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
      userId: 'u1',
      scopeType: 'org_unit',
      scopeId: 'ou-root',
      topicKey: 'style',
      title: 'Root style',
      content: 'Root rule',
    });
    await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'org_unit',
      scopeId: 'ou-sales',
      topicKey: 'sales-only',
      title: 'Sales sibling',
      content: 'Must not leak to Eng',
    });
    const engInherited = await listImportantMemories(db, {
      userId: 'u1',
      scopeType: 'org_unit',
      scopeId: 'ou-eng',
      includeInherited: true,
      orgUnitIds: ['ou-eng', 'ou-sales'], // Deliberately spoof sibling; DB tree must exclude ou-sales!
    });
    expect(engInherited.memories.map((m) => m.title)).toContain('Root style');
    expect(engInherited.memories.map((m) => m.title)).not.toContain('Sales sibling');

    // Cross-scope replacesIds bumps BOTH project and org_unit revisions.
    const projReplace = await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/acl',
      title: 'Doc-backed rule',
      content: 'Follow own.md',
      sourceDocId: 'doc-own',
      sourceDocVersion: 1,
      sourceDocSha256: 'sha_v1',
      replacesIds: [orgMem.memory.id],
    });
    expect(projReplace.supersededIds).toContain(orgMem.memory.id);
    expect(projReplace.affectedScopes.length).toBe(2);
    expect(projReplace.memory.sourceDocUpdated).toBe(true);

    // Inaccessible doc owned by u2 must NEVER set sourceDocUpdated=true.
    const privDocMem = await saveImportantMemory(db, {
      userId: 'u1',
      actorUserId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/acl',
      title: 'Secret doc ref',
      content: 'No leak',
      sourceDocId: 'doc-priv-other',
      sourceDocVersion: 1,
      sourceDocSha256: 'sha_old',
    });
    expect(privDocMem.memory.sourceDocUpdated).toBeUndefined();

    // Expired always item auto-demotes to on_demand.
    const expired = await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/acl',
      title: 'Temp always',
      content: 'Should demote',
      tier: 'always',
      expiresAt: Date.now() - 10_000,
    });
    expect(expired.memory.tier).toBe('on_demand');

    // Soft delete -> restore succeeds and preserves data.
    const deleted = await deleteImportantMemory(db, { userId: 'u1', id: projReplace.memory.id });
    expect(deleted.memory?.status).toBe('trashed');
    const restored = await restoreImportantMemory(db, { userId: 'u1', id: projReplace.memory.id });
    expect(restored.memory.status).toBe('active');
  });

  it('imports legacy observations losslessly (>8000 chars), distinguishes duplicates vs rejected, and stays idempotent', async () => {
    const longContent = 'A'.repeat(12_000);
    const res1 = await importLegacyObservations(db, {
      userId: 'u1',
      items: [
        { legacySourceId: 'obs:long-1', projectKey: 'repo/legacy', title: 'Long note', content: longContent, category: 'fact' },
        { legacySourceId: 'obs:bad', projectKey: '', title: 'Bad', content: 'Missing projectKey' },
      ],
    });
    expect(res1.imported).toBe(1);
    expect(res1.duplicates).toBe(0);
    expect(res1.rejected).toBe(1);
    expect(res1.affectedScopes).toEqual(['repo/legacy']);

    const stored = await db.queryOne<{ content: string; tier: string }>(
      `SELECT content, tier FROM important_memories WHERE user_id = 'u1' AND legacy_source_id = 'obs:long-1'`,
    );
    expect(stored?.content.length).toBe(12_000);
    expect(stored?.tier).toBe('on_demand');

    const res2 = await importLegacyObservations(db, {
      userId: 'u1',
      items: [
        { legacySourceId: 'obs:long-1', projectKey: 'repo/legacy', title: 'Long note', content: longContent, category: 'fact' },
      ],
    });
    expect(res2.imported).toBe(0);
    expect(res2.duplicates).toBe(1);
    expect(res2.rejected).toBe(0);
  });

  it('supersedes prior legacy_source_id entries atomically on replacesLegacySourceIds and deduplicates retries', async () => {
    const first = await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/compat',
      title: 'Legacy A',
      content: 'Old observation A',
      tier: 'on_demand',
      legacySourceId: 'obs:compat-a',
    });
    expect(first.memory.status).toBe('active');

    // Retry with same legacySourceId returns the existing active row idempotently.
    const retryA = await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/compat',
      title: 'Legacy A retry',
      content: 'Old observation A',
      tier: 'on_demand',
      legacySourceId: 'obs:compat-a',
    });
    expect(retryA.memory.id).toBe(first.memory.id);
    expect(retryA.supersededIds).toEqual([]);

    // Save B replacing obs:compat-a -> only B remains active.
    const second = await saveImportantMemory(db, {
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'repo/compat',
      title: 'Legacy B',
      content: 'New observation B',
      tier: 'on_demand',
      legacySourceId: 'obs:compat-b',
      replacesLegacySourceIds: ['obs:compat-a'],
    });
    expect(second.supersededIds).toContain(first.memory.id);

    const activeRows = await db.query<{ id: string }>(
      `SELECT id FROM important_memories WHERE user_id = 'u1' AND scope_type = 'project' AND scope_id = 'repo/compat' AND status = 'active'`,
    );
    expect(activeRows.map((r) => r.id)).toEqual([second.memory.id]);
  });
});
