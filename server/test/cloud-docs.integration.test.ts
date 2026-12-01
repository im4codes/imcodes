/**
 * Real PostgreSQL integration tests for Cloud Docs & Recent Documents (migration 105,
 * idempotency & partial-DDL retry, multi-user team FKs, partial unique share indexes,
 * and concurrent CAS commitCloudDocContent).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser } from '../src/db/queries.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { signJwt } from '../src/security/crypto.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import type { EnterpriseCloudDocShareChangeContext } from '../src/enterprise-contract.js';
import {
  applyCloudDocAutoAiSummaryIfUnchanged,
  claimCloudDocAutoSummaryDispatch,
  commitCloudDocContent,
  createCloudDocFolder,
  deleteCloudDocFolderTree,
  failCloudDocAutoSummaryDispatchClaim,
  getCloudDocById,
  insertCloudDoc,
  listCloudDocSharesForTarget,
  listRecentDocumentsRaw,
  listSharedCloudItemsForUser,
  resolveCloudDocAccess,
  revokeCloudDocShare,
  rowToCloudDocItem,
  startCloudDocAutoSummaryExecution,
  touchCloudDocOpened,
  updateCloudDocAutoAiSummaryIfUnchanged,
  updateCloudDocMetadata,
  upsertCloudDocShare,
} from '../src/db/cloud-docs.js';

let db: Database;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterAll(async () => {
  await db.close();
});

describe('cloud-docs & migration 105 PostgreSQL integration', () => {
  it('verifies migration 105 idempotency, partial-DDL recovery, and multi-user + teams FKs', async () => {
    const now = Date.now();
    await createUser(db, 'cd-owner', 'cd_owner', 'Owner');
    await createUser(db, 'cd-member', 'cd_member', 'Member');
    await createUser(db, 'cd-outsider', 'cd_outsider', 'Outsider');
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at)
       VALUES ($1, $2, $3, 'free', $4)
       ON CONFLICT (id) DO NOTHING`,
      ['cd-team-1', 'Core Group', 'cd-owner', now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at)
       VALUES ($1, $2, 'owner', $3), ($1, $4, 'member', $3)
       ON CONFLICT (team_id, user_id) DO NOTHING`,
      ['cd-team-1', 'cd-owner', now, 'cd-member'],
    );

    const folder = await createCloudDocFolder(db, { userId: 'cd-owner', name: 'Specs' });
    const doc = await insertCloudDoc(db, {
      id: 'cd-pg-doc-1',
      userId: 'cd-owner',
      folderId: folder.id,
      name: 'Spec.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 128,
      contentSha256: 'abc123',
      storageKey: 'cd-owner/cd-pg-doc-1/v1',
    });
    expect(Number(doc.doc_version)).toBe(1);

    // 1. Re-run migration 105 on already-populated DB (idempotency #2)
    await db.execute("DELETE FROM _migrations WHERE name = '105_cloud_docs_and_recent_documents.sql'");
    await runMigrations(db);

    // 2. Partial DDL rollback/retry: drop subset of objects created by 105 and re-run migration 105
    await db.exec(`
      DROP INDEX IF EXISTS uq_cloud_doc_shares_active_user;
      DROP TABLE IF EXISTS recent_documents;
    `);
    await db.execute("DELETE FROM _migrations WHERE name = '105_cloud_docs_and_recent_documents.sql'");
    await runMigrations(db);

    for (const rel of ['cloud_doc_folders', 'cloud_docs', 'recent_documents', 'cloud_doc_shares', 'uq_cloud_doc_shares_active_user']) {
      const reg = await db.queryOne<{ oid: string | null }>('SELECT to_regclass($1) AS oid', [rel]);
      expect(reg?.oid).toBeTruthy();
    }

    // 3. Share FK & CHECK constraints + partial unique index across soft-revoke/re-share
    await expect(
      db.execute(
        `INSERT INTO cloud_doc_shares (id, target_kind, target_id, share_mode, target_team_id, target_user_id, role, allow_download, created_by, created_at, updated_at)
         VALUES ('bad-chk', 'doc', $1, 'team', 'cd-team-1', 'cd-member', 'viewer', TRUE, 'cd-owner', $2, $2)`,
        [doc.id, now],
      ),
    ).rejects.toThrow();

    const teamShare = await upsertCloudDocShare(db, {
      targetKind: 'folder',
      targetId: folder.id,
      shareMode: 'team',
      targetTeamId: 'cd-team-1',
      role: 'editor',
      allowDownload: true,
      createdBy: 'cd-owner',
    });
    const sharedBefore = await listSharedCloudItemsForUser(db, 'cd-member');
    expect(sharedBefore.sharedDocs.some((d) => d.id === doc.id && d.role === 'editor')).toBe(true);

    // Doc override downgrades member to viewer without download
    const docOverride = await upsertCloudDocShare(db, {
      targetKind: 'doc',
      targetId: doc.id,
      shareMode: 'user',
      targetUserId: 'cd-member',
      role: 'viewer',
      allowDownload: false,
      createdBy: 'cd-owner',
    });
    const accessDowngraded = await resolveCloudDocAccess(db, doc.id, 'cd-member');
    expect(accessDowngraded).toMatchObject({ allowed: true, role: 'viewer', allowDownload: false });

    // Soft-revoke & re-share same user succeeds cleanly under partial unique index WHERE revoked_at IS NULL
    expect(await revokeCloudDocShare(db, { shareId: docOverride.id, createdBy: 'cd-owner' })).toBe(true);
    const reShared = await upsertCloudDocShare(db, {
      targetKind: 'doc',
      targetId: doc.id,
      shareMode: 'user',
      targetUserId: 'cd-member',
      role: 'editor',
      allowDownload: true,
      createdBy: 'cd-owner',
    });
    expect(reShared.id).not.toBe(docOverride.id);

    // Outsider stays denied
    expect(await resolveCloudDocAccess(db, doc.id, 'cd-outsider')).toMatchObject({ allowed: false });

    // Cleanup folder tree cascades cleanly
    await revokeCloudDocShare(db, { shareId: teamShare.id, createdBy: 'cd-owner' });
    await revokeCloudDocShare(db, { shareId: reShared.id, createdBy: 'cd-owner' });
    const deleted = await deleteCloudDocFolderTree(db, 'cd-owner', folder.id);
    expect(deleted?.deletedFolderIds).toContain(folder.id);
    expect(deleted?.storageKeys).toContain(doc.storage_key);
  });

  it('guarantees single winner under concurrent commitCloudDocContent CAS updates in PostgreSQL', async () => {
    const doc = await insertCloudDoc(db, {
      id: 'cd-pg-cas-1',
      userId: 'cd-owner',
      folderId: null,
      name: 'Concurrent.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 64,
      contentSha256: 'v1hash',
      storageKey: 'cd-owner/cd-pg-cas-1/v1',
    });

    const writers = Array.from({ length: 5 }, (_, idx) =>
      commitCloudDocContent(db, {
        docId: doc.id,
        userId: 'cd-owner',
        expectedVersion: 1,
        bumpVersion: true,
        newStorageKey: `cd-owner/cd-pg-cas-1/v2-writer-${idx}`,
        sizeBytes: 200 + idx,
        contentSha256: `v2hash-${idx}`,
      }),
    );

    const results = await Promise.all(writers);
    const committed = results.filter((r) => r.status === 'committed');
    const conflicts = results.filter((r) => r.status === 'conflict');

    expect(committed).toHaveLength(1);
    expect(conflicts).toHaveLength(4);
    if (committed[0]?.status === 'committed') {
      expect(Number(committed[0].doc.doc_version)).toBe(2);
      expect(committed[0].doc.storage_key).toMatch(/^cd-owner\/cd-pg-cas-1\/v2-writer-/);
    }
  });

  it('migration 108 cleans up unverified .md rows idempotently while preserving ONLYOFFICE-verified .md and Office docs', async () => {
    const now = Date.now();
    // Ensure table starts from pre-108 state (Test 1 recreated recent_documents at migration 105)
    await db.exec('ALTER TABLE recent_documents DROP COLUMN IF EXISTS opened_with_onlyoffice');
    await db.execute(
      `INSERT INTO recent_documents (
         id, user_id, source_kind, source_key, server_id, server_name, session_name,
         file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at
       ) VALUES
       ('rdoc_legacy_md', 'cd-owner', 'server_file', 'srv:srv-1:/repo/LEGACY.MD', 'srv-1', 'Node', NULL, '/repo/LEGACY.MD', NULL, 'LEGACY.MD', 'text/markdown', 'view', 1, $1, $1),
       ('rdoc_valid_docx', 'cd-owner', 'server_file', 'srv:srv-1:/repo/Valid.docx', 'srv-1', 'Node', NULL, '/repo/Valid.docx', NULL, 'Valid.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'edit', 1, $1, $1)`,
      [now],
    );

    // Apply migration 108 on pre-existing polluted data
    await db.execute("DELETE FROM _migrations WHERE name = '108_cleanup_non_onlyoffice_md_recent_documents.sql'");
    await runMigrations(db);

    const afterFirstRun = await db.query<{ id: string }>(
      'SELECT id FROM recent_documents WHERE user_id = $1 ORDER BY id ASC',
      ['cd-owner'],
    );
    expect(afterFirstRun.map((r) => r.id)).toEqual(['rdoc_valid_docx']);

    // Now insert a genuine ONLYOFFICE-opened .md entry AND another unverified .md entry, then re-run 108 (idempotency)
    await db.execute(
      `INSERT INTO recent_documents (
         id, user_id, source_kind, source_key, server_id, server_name, session_name,
         file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at, opened_with_onlyoffice
       ) VALUES
       ('rdoc_oo_md', 'cd-owner', 'server_file', 'srv:srv-1:/repo/OO.md', 'srv-1', 'Node', NULL, '/repo/OO.md', NULL, 'OO.md', 'text/markdown', 'edit', 1, $1, $1, TRUE),
       ('rdoc_unverified_md', 'cd-owner', 'server_file', 'srv:srv-1:/repo/BAD.md', 'srv-1', 'Node', NULL, '/repo/BAD.md', NULL, 'BAD.md', 'text/markdown', 'view', 1, $1, $1, FALSE)`,
      [now],
    );

    await db.execute("DELETE FROM _migrations WHERE name = '108_cleanup_non_onlyoffice_md_recent_documents.sql'");
    await runMigrations(db);

    const remaining = await db.query<{ id: string }>(
      'SELECT id FROM recent_documents WHERE user_id = $1 ORDER BY id ASC',
      ['cd-owner'],
    );
    expect(remaining.map((r) => r.id)).toEqual(['rdoc_oo_md', 'rdoc_valid_docx']);

    // Post-migration stale writer boundary (F2): old server pod inserts unverified .md omitting opened_with_onlyoffice
    // (DEFAULT FALSE) after migration 108 already ran -> listRecentDocumentsRaw excludes them BEFORE LIMIT
    // while keeping verified .md (TRUE), Office/PDF docs (FALSE), and per-user / same-source_key isolation.
    const newerTs = now + 50_000;
    await db.execute(
      `INSERT INTO recent_documents (
         id, user_id, source_kind, source_key, server_id, server_name, session_name,
         file_path, cloud_doc_id, title, mime_type, open_mode, open_count, last_opened_at, created_at
       ) VALUES
       ('rdoc_old_pod_1', 'cd-owner', 'server_file', 'srv:srv-1:/repo/after-1.md', 'srv-1', 'Node', NULL, '/repo/after-1.md', NULL, 'after-1.md', 'text/markdown', 'view', 1, $1, $1),
       ('rdoc_old_pod_2', 'cd-owner', 'server_file', 'srv:srv-1:/repo/AFTER-2.MD', 'srv-1', 'Node', NULL, '/repo/AFTER-2.MD', NULL, 'AFTER-2.MD', 'text/markdown; charset=utf-8', 'view', 1, $2, $2),
       ('rdoc_old_pod_3', 'cd-owner', 'cloud_doc', 'cdoc:legacy-md-note', NULL, NULL, NULL, NULL, NULL, 'note.md', 'text/plain', 'view', 1, $3, $3),
       ('rdoc_member_unverified', 'cd-member', 'server_file', 'srv:srv-1:/repo/OO.md', 'srv-1', 'Node', NULL, '/repo/OO.md', NULL, 'OO.md', 'text/markdown', 'view', 1, $3, $3),
       ('rdoc_member_pdf', 'cd-member', 'server_file', 'srv:srv-1:/repo/Guide.pdf', 'srv-1', 'Node', NULL, '/repo/Guide.pdf', NULL, 'Guide.pdf', 'application/pdf', 'view', 1, $1, $1)`,
      [newerTs, newerTs + 1, newerTs + 2],
    );

    const ownerVisible = await listRecentDocumentsRaw(db, 'cd-owner', 2);
    expect(ownerVisible.map((r) => r.id).sort()).toEqual(['rdoc_oo_md', 'rdoc_valid_docx']);

    const memberVisible = await listRecentDocumentsRaw(db, 'cd-member', 10);
    expect(memberVisible.map((r) => r.id)).toEqual(['rdoc_member_pdf']);
  });

  it('migration 122 recovery, single-statement atomic metadata/CAS updates, and ai_summary_source preservation in PostgreSQL', async () => {
    const folder = await createCloudDocFolder(db, { userId: 'cd-owner', name: 'PgSkillFolder' });
    const autoDoc = await insertCloudDoc(db, {
      id: 'cd-pg-ai-1',
      userId: 'cd-owner',
      folderId: folder.id,
      name: 'SKILL.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 32,
      contentSha256: 'sha1',
      storageKey: 'cd-owner/cd-pg-ai-1/v1',
      aiSummary: 'Auto v1',
      aiSummarySource: 'auto',
    });
    expect(autoDoc.ai_index_mode).toBe('auto');
    expect(autoDoc.ai_summary).toBe('Auto v1');
    expect(autoDoc.ai_summary_source).toBe('auto');

    // Partial-DDL rollback & retry on populated rows preserves existing data
    await db.exec(`
      DROP INDEX IF EXISTS idx_cloud_docs_user_ai_pin;
      ALTER TABLE cloud_docs DROP COLUMN IF EXISTS ai_summary_source;
    `);
    await db.execute("DELETE FROM _migrations WHERE name = '122_cloud_doc_ai_skill_index.sql'");
    await runMigrations(db);
    const recovered = await getCloudDocById(db, 'cd-pg-ai-1', 'cd-owner');
    expect(recovered?.ai_summary).toBe('Auto v1');
    expect(recovered?.ai_summary_source).toBe('auto');

    // Concurrent metadata updates touching disjoint fields (rename vs aiIndexMode) do NOT overwrite each other
    const [renamed, moded] = await Promise.all([
      updateCloudDocMetadata(db, { userId: 'cd-owner', docId: 'cd-pg-ai-1', name: 'skill-updated.md', expectedVersion: 1 }),
      updateCloudDocMetadata(db, { userId: 'cd-owner', docId: 'cd-pg-ai-1', aiIndexMode: 'pin', expectedVersion: 1 }),
    ]);
    expect(renamed).toBeTruthy();
    expect(moded).toBeTruthy();
    const afterConcurrentMeta = await getCloudDocById(db, 'cd-pg-ai-1', 'cd-owner');
    expect(afterConcurrentMeta?.name).toBe('skill-updated.md');
    expect(afterConcurrentMeta?.ai_index_mode).toBe('pin');

    // Auto-source clears to '' cleanly on empty content commit
    const clearedCommit = await commitCloudDocContent(db, {
      docId: 'cd-pg-ai-1',
      userId: 'cd-owner',
      expectedVersion: 1,
      bumpVersion: true,
      newStorageKey: 'cd-owner/cd-pg-ai-1/v2',
      sizeBytes: 0,
      contentSha256: 'emptysha',
      autoAiSummary: '',
    });
    expect(clearedCommit.status).toBe('committed');
    if (clearedCommit.status === 'committed') {
      expect(clearedCommit.doc.ai_summary).toBe('');
      expect(clearedCommit.doc.ai_summary_source).toBe('auto');
      expect(clearedCommit.doc.ai_index_mode).toBe('pin');
    }

    // Manual summary (even with same text) survives subsequent auto content commits
    const manualPatched = await updateCloudDocMetadata(db, {
      userId: 'cd-owner',
      docId: 'cd-pg-ai-1',
      aiSummary: 'Pinned operator note',
      expectedVersion: 2,
    });
    expect(manualPatched?.ai_summary_source).toBe('manual');

    const postManualCommit = await commitCloudDocContent(db, {
      docId: 'cd-pg-ai-1',
      userId: 'cd-owner',
      expectedVersion: 2,
      bumpVersion: true,
      newStorageKey: 'cd-owner/cd-pg-ai-1/v3',
      sizeBytes: 50,
      contentSha256: 'v3sha',
      autoAiSummary: 'Different auto summary',
    });
    expect(postManualCommit.status).toBe('committed');
    if (postManualCommit.status === 'committed') {
      expect(postManualCommit.doc.ai_summary).toBe('Pinned operator note');
      expect(postManualCommit.doc.ai_summary_source).toBe('manual');
    }

    await deleteCloudDocFolderTree(db, 'cd-owner', folder.id);
  });

  it('rolls back real PostgreSQL share mutations when onCloudDocShareChangedInTx throws and serializes concurrent doc share updates', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-cd-pg-share-hooks-'));
    try {
      const storage = new LocalCloudDocStorage(tmpDir);
      const jwtKey = 'pg-integration-cloud-doc-hooks-secret-32chars';
      const env: Env = {
        DB: db,
        DATABASE_URL: process.env.TEST_DATABASE_URL!,
        JWT_SIGNING_KEY: jwtKey,
        BOT_ENCRYPTION_KEY: 'test-bot-key',
        SERVER_URL: 'https://app.im.codes',
        IMCODES_CLOUD_DOCS_DIR: tmpDir,
        NODE_ENV: 'test',
      };
      const app = buildApp(env, { cloudDocStorage: storage });
      const ownerToken = signJwt({ sub: 'cd-owner', username: 'cd_owner', role: 'user' }, jwtKey);
      const authHeaders = {
        Authorization: `Bearer ${ownerToken}`,
        'Content-Type': 'application/json',
      };

      const doc = await insertCloudDoc(db, {
        id: 'cd-pg-hook-doc',
        userId: 'cd-owner',
        folderId: null,
        name: 'PgHookDoc.docx',
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 64,
        contentSha256: 'hooksha',
        storageKey: 'cd-owner/cd-pg-hook-doc/v1',
      });

      const recordedChanges: EnterpriseCloudDocShareChangeContext[] = [];
      let shouldThrow = true;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'pg-test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        onCloudDocShareChangedInTx: async (tx, change) => {
          // Prove real transactional isolation: share write is visible inside `tx`, aborted on throw
          if (change.changeKind === 'grant') {
            const inTxRow = await tx.queryOne<{ id: string }>(
              'SELECT id FROM cloud_doc_shares WHERE id = $1 AND revoked_at IS NULL',
              [change.shareId],
            );
            expect(inTxRow?.id).toBe(change.shareId);
          }
          if (shouldThrow) {
            throw new Error('pg_rollback_hook');
          }
          recordedChanges.push(change);
        },
      });

      // 1. Throw on grant -> real PostgreSQL rolls back INSERT
      const badGrant = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'cd-team-1',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(badGrant.status).toBe(500);
      expect(await listCloudDocSharesForTarget(db, 'doc', doc.id)).toEqual([]);

      // 2. Grant succeeds when hook stops throwing
      shouldThrow = false;
      const okGrant = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: doc.id,
          shareMode: 'team',
          targetTeamId: 'cd-team-1',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(okGrant.status).toBe(201);
      const { share } = (await okGrant.json()) as { share: { id: string } };

      // 3. Throw on revoke -> real PostgreSQL rolls back `revoked_at`
      shouldThrow = true;
      const badRevoke = await app.request(`/api/cloud-docs/shares/${share.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(badRevoke.status).toBe(500);
      const sharesAfterFailedRevoke = await listCloudDocSharesForTarget(db, 'doc', doc.id);
      expect(sharesAfterFailedRevoke).toHaveLength(1);
      expect(sharesAfterFailedRevoke[0]!.id).toBe(share.id);

      // 4. Two concurrent POST updates on the same doc serialize via FOR UPDATE doc row lock with zero unique/deadlock errors
      shouldThrow = false;
      recordedChanges.length = 0;
      const [concurrentA, concurrentB] = await Promise.all([
        app.request('/api/cloud-docs/shares', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            targetKind: 'doc',
            targetId: doc.id,
            shareMode: 'team',
            targetTeamId: 'cd-team-1',
            role: 'editor',
            allowDownload: false,
          }),
        }),
        app.request('/api/cloud-docs/shares', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            targetKind: 'doc',
            targetId: doc.id,
            shareMode: 'user',
            targetUserId: 'cd-outsider',
            role: 'viewer',
            allowDownload: true,
          }),
        }),
      ]);
      expect(concurrentA.status).toBe(201);
      expect(concurrentB.status).toBe(201);
      expect(recordedChanges.length).toBe(2);
      const finalShares = await listCloudDocSharesForTarget(db, 'doc', doc.id);
      expect(finalShares).toHaveLength(2);

      // 5. P0-3 counterexample: ancestor folder delete overlaps with concurrent descendant doc share write in PostgreSQL.
      // POST holds FOR UPDATE on nestedDoc inside authorizeCloudDocShareInTx while DELETE blocks on nestedDoc lock,
      // then re-reads locked activeShares after POST commits so folder_delete sees updated previousRole='editor' and leaves zero shares.
      const parentRes = await app.request('/api/cloud-docs/folders', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'PgOverlapParent' }),
      });
      expect(parentRes.status).toBe(201);
      const { folder: parentFolder } = (await parentRes.json()) as { folder: { id: string } };

      const childRes = await app.request('/api/cloud-docs/folders', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'PgOverlapChild', parentId: parentFolder.id }),
      });
      expect(childRes.status).toBe(201);
      const { folder: childFolder } = (await childRes.json()) as { folder: { id: string } };

      const nestedDoc = await insertCloudDoc(db, {
        id: 'cd-pg-nested-tree-doc',
        userId: 'cd-owner',
        folderId: childFolder.id,
        name: 'PgNestedTree.docx',
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 64,
        contentSha256: 'nestedsha',
        storageKey: 'cd-owner/cd-pg-nested-tree-doc/v1',
      });

      recordedChanges.length = 0;
      const initialNestedShareRes = await app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: nestedDoc.id,
          shareMode: 'team',
          targetTeamId: 'cd-team-1',
          role: 'viewer',
          allowDownload: true,
        }),
      });
      expect(initialNestedShareRes.status).toBe(201);
      const { share: nestedShare } = (await initialNestedShareRes.json()) as { share: { id: string } };

      let resolvePostLockedDoc!: () => void;
      const postLockedDocPromise = new Promise<void>((resolve) => {
        resolvePostLockedDoc = resolve;
      });
      let releasePostCommit!: () => void;
      const allowPostCommitPromise = new Promise<void>((resolve) => {
        releasePostCommit = resolve;
      });

      recordedChanges.length = 0;
      __setLoadedEnterpriseServerPluginForTests({
        name: 'pg-test-enterprise',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 2 },
        registerRoutes: () => {},
        authorizeCloudDocShareInTx: async (_tx, ctx) => {
          if (ctx.shareMode === 'team' && ctx.targetTeamId === 'cd-team-1') {
            resolvePostLockedDoc();
            await allowPostCommitPromise;
          }
          return { allowed: true };
        },
        onCloudDocShareChangedInTx: async (_tx, change) => {
          recordedChanges.push(change);
        },
      });

      const overlappingPostPromise = app.request('/api/cloud-docs/shares', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          targetKind: 'doc',
          targetId: nestedDoc.id,
          shareMode: 'team',
          targetTeamId: 'cd-team-1',
          role: 'editor',
          allowDownload: true,
        }),
      });

      await postLockedDocPromise;

      let treeDeleteSettled = false;
      const overlappingDeletePromise = app
        .request(`/api/cloud-docs/folders/${parentFolder.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerToken}` },
        })
        .then((res) => {
          treeDeleteSettled = true;
          return res;
        });

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(treeDeleteSettled).toBe(false);

      releasePostCommit();
      const [overlapPostRes, overlapDeleteRes] = await Promise.all([
        overlappingPostPromise,
        overlappingDeletePromise,
      ]);
      expect(overlapPostRes.status).toBe(201);
      expect(overlapDeleteRes.status).toBe(200);

      const nestedEvents = recordedChanges.filter((c) => c.targetId === nestedDoc.id);
      expect(nestedEvents).toHaveLength(2);
      expect(nestedEvents[0]).toMatchObject({
        changeKind: 'update',
        shareId: nestedShare.id,
        previousRole: 'viewer',
        newRole: 'editor',
      });
      expect(nestedEvents[1]).toMatchObject({
        changeKind: 'folder_delete',
        shareId: nestedShare.id,
        previousRole: 'editor',
        newRole: null,
      });

      const remainingShares = await db.query<{ id: string }>(
        'SELECT id FROM cloud_doc_shares WHERE target_id = ANY($1::text[])',
        [[parentFolder.id, childFolder.id, nestedDoc.id]],
      );
      expect(remainingShares).toEqual([]);
      const remainingDocs = await db.query<{ id: string }>(
        'SELECT id FROM cloud_docs WHERE id = $1',
        [nestedDoc.id],
      );
      expect(remainingDocs).toEqual([]);
      const remainingFolders = await db.query<{ id: string }>(
        'SELECT id FROM cloud_doc_folders WHERE id = ANY($1::text[])',
        [[parentFolder.id, childFolder.id]],
      );
      expect(remainingFolders).toEqual([]);
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces ai_summary_source and content_sha256 CAS in real PostgreSQL updateCloudDocAutoAiSummaryIfUnchanged', async () => {
    await createUser(db, 'cd-sum-owner', 'cd_sum_owner', 'Summary Owner');
    const autoDoc = await insertCloudDoc(db, {
      id: 'cd-pg-sum-auto',
      userId: 'cd-sum-owner',
      folderId: null,
      name: 'Notes.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 64,
      contentSha256: 'sha-auto-v1',
      storageKey: 'cd-sum-owner/cd-pg-sum-auto/v1',
      aiSummary: 'Initial rule summary.',
      aiSummarySource: 'auto',
    });
    expect(autoDoc.ai_summary_source).toBe('auto');

    // Matching auto + sha writes back sanitized single-sentence <=100 chars
    expect(await updateCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: autoDoc.id,
      userId: 'cd-sum-owner',
      expectedContentSha256: 'sha-auto-v1',
      aiSummary: 'Summary: PG integration summary first sentence. Second sentence trimmed.',
    })).toBe(true);
    expect((await getCloudDocById(db, autoDoc.id))?.ai_summary).toBe('PG integration summary first sentence.');

    // Commit newer version -> old sha rejected by CAS
    const committed = await commitCloudDocContent(db, {
      docId: autoDoc.id,
      userId: 'cd-sum-owner',
      expectedVersion: 1,
      bumpVersion: true,
      newStorageKey: 'cd-sum-owner/cd-pg-sum-auto/v2',
      sizeBytes: 90,
      contentSha256: 'sha-auto-v2',
      autoAiSummary: 'V2 rule summary.',
    });
    expect(committed.status).toBe('committed');
    expect(await updateCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: autoDoc.id,
      userId: 'cd-sum-owner',
      expectedContentSha256: 'sha-auto-v1',
      aiSummary: 'Stale v1 overwrite',
    })).toBe(false);
    expect((await getCloudDocById(db, autoDoc.id))?.ai_summary).toBe('V2 rule summary.');

    // Manual update flips ai_summary_source='manual' -> subsequent auto CAS writeback is refused
    await updateCloudDocMetadata(db, {
      userId: 'cd-sum-owner',
      docId: autoDoc.id,
      expectedVersion: 2,
      aiSummary: 'Pinned manual summary. Second line kept.',
    });
    const afterManual = await getCloudDocById(db, autoDoc.id);
    expect(afterManual?.ai_summary_source).toBe('manual');
    expect(afterManual?.ai_summary).toBe('Pinned manual summary. Second line kept.');

    expect(await updateCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: autoDoc.id,
      userId: 'cd-sum-owner',
      expectedContentSha256: 'sha-auto-v2',
      aiSummary: 'Auto attempt after manual',
    })).toBe(false);
    expect((await getCloudDocById(db, autoDoc.id))?.ai_summary).toBe('Pinned manual summary. Second line kept.');

    // Cross-pod atomic dispatch claim in real PostgreSQL: concurrent Pod B + Pod C receivers produce ONLY 1 WS frame globally.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdoc-pg-claim-'));
    try {
      const storage = new LocalCloudDocStorage(tmpDir);
      const docBytes = Buffer.from('# Multi-pod PG Claim\n\nSingle winner across Pod B and Pod C.', 'utf8');
      const written = await storage.write('cd-sum-owner/cd-pg-claim-v1', docBytes);
      const claimDoc = await insertCloudDoc(db, {
        id: 'cd-pg-claim-doc',
        userId: 'cd-sum-owner',
        folderId: null,
        name: 'Claim.md',
        ext: '.md',
        mimeType: 'text/markdown',
        sizeBytes: written.sizeBytes,
        contentSha256: written.sha256,
        storageKey: 'cd-sum-owner/cd-pg-claim-v1',
        aiSummary: 'Initial claim summary.',
        aiSummarySource: 'auto',
      });
      const { deliverCloudDocAutoSummaryLocally } = await import('../src/routes/cloud-docs.js');
      const podBFrames: string[] = [];
      const podCFrames: string[] = [];
      const notification = {
        docId: claimDoc.id,
        userId: 'cd-sum-owner',
        contentSha256: written.sha256,
        targetServerIds: ['srv-pg-b', 'srv-pg-c'],
      };
      const [winnerB, winnerC] = await Promise.all([
        deliverCloudDocAutoSummaryLocally(db, storage, 'pg-claim-signing-key-32bytes-minimum', notification, (id) =>
          id === 'srv-pg-b'
            ? { rebalanceDaemonConnection: () => false, isFullDaemonConnected: () => true, sendToDaemon: (m) => { podBFrames.push(m); return true; } }
            : undefined),
        deliverCloudDocAutoSummaryLocally(db, storage, 'pg-claim-signing-key-32bytes-minimum', notification, (id) =>
          id === 'srv-pg-c'
            ? { rebalanceDaemonConnection: () => false, isFullDaemonConnected: () => true, sendToDaemon: (m) => { podCFrames.push(m); return true; } }
            : undefined),
      ]);
      expect([winnerB, winnerC].filter(Boolean)).toHaveLength(1);
      expect(podBFrames.length + podCFrames.length).toBe(1);

      // Verify SQL lease-fencing in real PostgreSQL: expired holder tokenA cannot refresh after tokenB claims, and release(tokenA) cannot wipe tokenB!
      const {
        claimCloudDocAutoSummaryDispatch,
        refreshCloudDocAutoSummaryDispatchClaim,
        releaseCloudDocAutoSummaryDispatchClaim,
      } = await import('../src/db/cloud-docs.js');
      const written2 = await storage.write('cd-sum-owner/cd-pg-claim-v2', Buffer.from('# V2 PG Claim\n\nLease fence test.', 'utf8'));
      const claimDoc2 = await insertCloudDoc(db, {
        id: 'cd-pg-fence-doc',
        userId: 'cd-sum-owner',
        folderId: null,
        name: 'Fence.md',
        ext: '.md',
        mimeType: 'text/markdown',
        sizeBytes: written2.sizeBytes,
        contentSha256: written2.sha256,
        storageKey: 'cd-sum-owner/cd-pg-claim-v2',
        aiSummary: 'Initial.',
        aiSummarySource: 'auto',
      });
      const t0 = 5_000_000;
      expect(await claimCloudDocAutoSummaryDispatch(db, {
        docId: claimDoc2.id,
        userId: 'cd-sum-owner',
        contentSha256: written2.sha256,
        claimToken: 'pg-tok-a',
        leaseMs: 120_000,
        now: t0,
      })).not.toBeNull();
      // Clock moves past 120s lease -> Pod B takes over with pg-tok-b
      const t1 = t0 + 121_000;
      expect(await claimCloudDocAutoSummaryDispatch(db, {
        docId: claimDoc2.id,
        userId: 'cd-sum-owner',
        contentSha256: written2.sha256,
        claimToken: 'pg-tok-b',
        leaseMs: 120_000,
        now: t1,
      })).not.toBeNull();
      // Expired holder A cannot refresh fence or wipe B's claim!
      expect(await refreshCloudDocAutoSummaryDispatchClaim(db, {
        docId: claimDoc2.id,
        userId: 'cd-sum-owner',
        contentSha256: written2.sha256,
        claimToken: 'pg-tok-a',
        leaseMs: 120_000,
        now: t1 + 100,
      })).toBe(false);
      expect(await releaseCloudDocAutoSummaryDispatchClaim(db, {
        docId: claimDoc2.id,
        contentSha256: written2.sha256,
        claimToken: 'pg-tok-a',
      })).toBe(false);
      // Holder B still owns valid fence & refreshes cleanly
      expect(await refreshCloudDocAutoSummaryDispatchClaim(db, {
        docId: claimDoc2.id,
        userId: 'cd-sum-owner',
        contentSha256: written2.sha256,
        claimToken: 'pg-tok-b',
        leaseMs: 120_000,
        now: t1 + 100,
      })).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks ai_summary_content_sha256 across auto, manual, heuristic, and content edits in real PostgreSQL', async () => {
    const {
      insertCloudDoc,
      getCloudDocById,
      updateCloudDocMetadata,
      commitCloudDocContent,
      applyCloudDocAutoAiSummaryIfUnchanged,
      isCloudDocSummaryUpToDate,
    } = await import('../src/db/cloud-docs.js');

    // 1. Auto heuristic fallback on insert leaves ai_summary_content_sha256 NULL -> not up-to-date
    const row1 = await insertCloudDoc(db, {
      id: 'cd-pg-sha-doc',
      userId: 'cd-owner',
      folderId: null,
      name: 'Notes.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 32,
      contentSha256: 'sha-content-1',
      storageKey: 'cd-owner/cd-pg-sha-doc/v1',
      aiSummary: 'Heuristic snippet',
      aiSummarySource: 'auto',
    });
    expect(row1.ai_summary_content_sha256).toBeNull();
    expect(isCloudDocSummaryUpToDate(row1)).toBe(false);

    // 2. Compression model completion stamps ai_summary_content_sha256 = content_sha256
    const row2 = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: row1.id,
      userId: 'cd-owner',
      expectedContentSha256: 'sha-content-1',
      aiSummary: 'Compression model summary v1',
    });
    expect(row2?.ai_summary_content_sha256).toBe('sha-content-1');
    expect(isCloudDocSummaryUpToDate(row2!)).toBe(true);

    // 3. Content edit with auto source clears ai_summary_content_sha256 until model finishes
    const committedAuto = await commitCloudDocContent(db, {
      docId: row1.id,
      userId: 'cd-owner',
      expectedVersion: 1,
      bumpVersion: true,
      newStorageKey: 'cd-owner/cd-pg-sha-doc/v2',
      sizeBytes: 64,
      contentSha256: 'sha-content-2',
      autoAiSummary: 'Heuristic v2 snippet',
    });
    expect(committedAuto.status).toBe('committed');
    if (committedAuto.status === 'committed') {
      expect(committedAuto.doc.ai_summary_content_sha256).toBeNull();
      expect(isCloudDocSummaryUpToDate(committedAuto.doc)).toBe(false);
    }

    // 4. Manual PATCH stamps ai_summary_content_sha256, clearing to '' sets NULL, and subsequent content edit invalidates manual summary
    const manualSaved = await updateCloudDocMetadata(db, {
      userId: 'cd-owner',
      docId: row1.id,
      aiSummary: 'Manual curated summary for v2',
    });
    expect(manualSaved?.ai_summary_content_sha256).toBe('sha-content-2');
    expect(isCloudDocSummaryUpToDate(manualSaved!)).toBe(true);

    const committedAfterManual = await commitCloudDocContent(db, {
      docId: row1.id,
      userId: 'cd-owner',
      expectedVersion: 2,
      bumpVersion: true,
      newStorageKey: 'cd-owner/cd-pg-sha-doc/v3',
      sizeBytes: 96,
      contentSha256: 'sha-content-3',
      autoAiSummary: 'Ignored heuristic while manual',
    });
    expect(committedAfterManual.status).toBe('committed');
    if (committedAfterManual.status === 'committed') {
      expect(committedAfterManual.doc.ai_summary).toBe('Manual curated summary for v2');
      expect(committedAfterManual.doc.ai_summary_content_sha256).toBe('sha-content-2');
      expect(isCloudDocSummaryUpToDate(committedAfterManual.doc)).toBe(false);
    }

    // 5. Migration 131 partial-DDL recovery & backfill sets ai_summary_content_sha256 = content_sha256 for non-empty summaries
    await db.exec('ALTER TABLE cloud_docs DROP COLUMN IF EXISTS ai_summary_content_sha256;');
    await db.execute("DELETE FROM _migrations WHERE name = '131_cloud_doc_ai_summary_content_sha.sql'");
    await runMigrations(db);
    const backfilled = await getCloudDocById(db, row1.id, 'cd-owner');
    expect(backfilled?.ai_summary_content_sha256).toBe('sha-content-3');

    const cleared = await updateCloudDocMetadata(db, {
      userId: 'cd-owner',
      docId: row1.id,
      aiSummary: '',
    });
    expect(cleared?.ai_summary_content_sha256).toBeNull();
    expect(isCloudDocSummaryUpToDate((await getCloudDocById(db, row1.id))!)).toBe(false);
  });

  it('preserves verified model summaries on same-byte normal & lease saves, fences claims & manual edits, and paginates recursive SQL subtrees in PG18', async () => {
    const {
      insertCloudDoc,
      getCloudDocById,
      updateCloudDocMetadata,
      commitCloudDocContent,
      acquireCloudDocWriteLeaseInTx,
      commitCloudDocContentWithLeaseInTx,
      claimCloudDocAutoSummaryDispatch,
      releaseCloudDocAutoSummaryDispatchClaim,
      applyCloudDocAutoAiSummaryIfUnchanged,
      listCloudDocSummaryBatchPlan,
      isCloudDocSummaryUpToDate,
    } = await import('../src/db/cloud-docs.js');

    // 1. Same-byte commitCloudDocContent AND commitCloudDocContentWithLeaseInTx preserve verified model summary & hash
    await insertCloudDoc(db, {
      id: 'cd-pg-samebyte',
      userId: 'cd-owner',
      folderId: null,
      name: 'SameByte.docx',
      ext: '.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 128,
      contentSha256: 'sha-same-1',
      storageKey: 'cd-owner/cd-pg-samebyte/v1',
      aiSummary: 'Heuristic initial line',
      aiSummarySource: 'auto',
    });
    const verified = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-samebyte',
      userId: 'cd-owner',
      expectedContentSha256: 'sha-same-1',
      aiSummary: 'Verified compression model summary.',
    });
    expect(verified?.ai_summary_content_sha256).toBe('sha-same-1');

    const sameNormal = await commitCloudDocContent(db, {
      docId: 'cd-pg-samebyte',
      userId: 'cd-owner',
      expectedVersion: 1,
      bumpVersion: true,
      newStorageKey: 'cd-owner/cd-pg-samebyte/v2',
      sizeBytes: 128,
      contentSha256: 'sha-same-1',
      autoAiSummary: 'Heuristic must not overwrite same-byte verified summary',
    });
    expect(sameNormal.status).toBe('committed');
    if (sameNormal.status === 'committed') {
      expect(sameNormal.doc.ai_summary).toBe('Verified compression model summary.');
      expect(sameNormal.doc.ai_summary_content_sha256).toBe('sha-same-1');
      expect(isCloudDocSummaryUpToDate(sameNormal.doc)).toBe(true);
    }

    const now = Date.now();
    await acquireCloudDocWriteLeaseInTx(db, {
      docId: 'cd-pg-samebyte',
      leaseToken: 'lease-tok-1',
      nextLeaseEpoch: 1,
      leaseExpiresAt: now + 60_000,
    });
    const sameLease = await commitCloudDocContentWithLeaseInTx(db, {
      docId: 'cd-pg-samebyte',
      userId: 'cd-owner',
      expectedVersion: 2,
      bumpVersion: true,
      bumpSaveSeq: false,
      currentSaveSeq: 0,
      leaseToken: 'lease-tok-1',
      leaseEpoch: 1,
      now,
      newStorageKey: 'cd-owner/cd-pg-samebyte/v3',
      sizeBytes: 128,
      contentSha256: 'sha-same-1',
      autoAiSummary: 'Heuristic lease must not overwrite same-byte verified summary',
    });
    expect(sameLease.status).toBe('committed');
    if (sameLease.status === 'committed') {
      expect(sameLease.doc.ai_summary).toBe('Verified compression model summary.');
      expect(sameLease.doc.ai_summary_content_sha256).toBe('sha-same-1');
    }

    // Verified same-SHA doc is rejected atomically by claimCloudDocAutoSummaryDispatch
    expect(await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-samebyte',
      userId: 'cd-owner',
      contentSha256: 'sha-same-1',
      claimToken: 'claim-should-fail',
      now,
      allowManualOverride: true,
    })).toBeNull();

    // 2. Manual source preservation + concurrent PATCH invalidating active claim token
    await insertCloudDoc(db, {
      id: 'cd-pg-manual-fence',
      userId: 'cd-owner',
      folderId: null,
      name: 'ManualFence.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 64,
      contentSha256: 'sha-man-v2',
      storageKey: 'cd-owner/cd-pg-manual-fence/v2',
      aiSummary: 'Older curated manual summary',
      aiSummarySource: 'manual',
      aiSummaryContentSha256: 'sha-man-v1',
    });
    const claimedManual = await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-manual-fence',
      userId: 'cd-owner',
      contentSha256: 'sha-man-v2',
      claimToken: 'claim-manual-1',
      now,
      allowManualOverride: true,
    });
    expect(claimedManual?.ai_summary_source).toBe('manual');

    // Concurrent manual PATCH clears active claim token
    const patchedManual = await updateCloudDocMetadata(db, {
      userId: 'cd-owner',
      docId: 'cd-pg-manual-fence',
      aiSummary: 'Freshly saved manual summary',
    });
    expect(patchedManual?.ai_summary_source).toBe('manual');
    expect(patchedManual?.ai_summary_content_sha256).toBe('sha-man-v2');

    // Old in-flight completion with stale claimToken is rejected atomically
    expect(await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-manual-fence',
      userId: 'cd-owner',
      expectedContentSha256: 'sha-man-v2',
      aiSummary: 'Stale model completion',
      allowManualOverride: true,
      claimToken: 'claim-manual-1',
    })).toBeNull();
    expect((await getCloudDocById(db, 'cd-pg-manual-fence', 'cd-owner'))?.ai_summary).toBe('Freshly saved manual summary');

    // Releasing an override claim keeps ai_summary_source = 'manual'
    await insertCloudDoc(db, {
      id: 'cd-pg-manual-rel',
      userId: 'cd-owner',
      folderId: null,
      name: 'ManualRelease.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 64,
      contentSha256: 'sha-rel-v2',
      storageKey: 'cd-owner/cd-pg-manual-rel/v2',
      aiSummary: 'Manual summary v1',
      aiSummarySource: 'manual',
      aiSummaryContentSha256: 'sha-rel-v1',
    });
    expect(await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-manual-rel',
      userId: 'cd-owner',
      contentSha256: 'sha-rel-v2',
      claimToken: 'claim-rel-1',
      now,
      allowManualOverride: true,
    })).not.toBeNull();
    expect(await releaseCloudDocAutoSummaryDispatchClaim(db, {
      docId: 'cd-pg-manual-rel',
      contentSha256: 'sha-rel-v2',
      claimToken: 'claim-rel-1',
    })).toBe(true);
    expect((await getCloudDocById(db, 'cd-pg-manual-rel', 'cd-owner'))?.ai_summary_source).toBe('manual');

    // 3. PG18 cyclic recursive CTE + >100 candidate cursor pagination
    const parentFld = await createCloudDocFolder(db, { userId: 'cd-owner', name: 'BatchRoot' });
    const childFld = await createCloudDocFolder(db, { userId: 'cd-owner', name: 'BatchChild', parentId: parentFld.id });
    const cycleFld = await createCloudDocFolder(db, { userId: 'cd-owner', name: 'BatchCycle', parentId: childFld.id });
    await db.execute('UPDATE cloud_doc_folders SET parent_id = $1 WHERE id = $2', [cycleFld.id, parentFld.id]);

    for (let i = 1; i <= 107; i += 1) {
      const id = `cd-pg-batch-${String(i).padStart(3, '0')}`;
      const isUnchanged = i <= 5;
      await insertCloudDoc(db, {
        id,
        userId: 'cd-owner',
        folderId: i % 2 === 0 ? childFld.id : cycleFld.id,
        name: `Doc${i}.md`,
        ext: '.md',
        mimeType: 'text/markdown',
        sizeBytes: 10,
        contentSha256: `sha-${i}`,
        storageKey: `cd-owner/${id}/v1`,
        aiSummary: isUnchanged ? 'Up-to-date summary' : '',
        aiSummarySource: 'auto',
        ...(isUnchanged ? { aiSummaryContentSha256: `sha-${i}` } : {}),
      });
    }

    const page1 = await listCloudDocSummaryBatchPlan(db, {
      userId: 'cd-owner',
      folderId: parentFld.id,
      limit: 100,
    });
    expect(page1.total).toBe(107);
    expect(page1.skippedUnchanged).toBe(5);
    expect(page1.candidates).toHaveLength(100);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBe('cd-pg-batch-105');

    const page2 = await listCloudDocSummaryBatchPlan(db, {
      userId: 'cd-owner',
      folderId: parentFld.id,
      cursor: page1.nextCursor,
      limit: 100,
    });
    expect(page2.total).toBe(107);
    expect(page2.skippedUnchanged).toBe(5);
    expect(page2.candidates.map((c) => c.id)).toEqual(['cd-pg-batch-106', 'cd-pg-batch-107']);
    expect(page2.truncated).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });

  it('rotates expectedClaimToken atomically and rejects legacy callbacks against active claims or verified summaries', async () => {
    const uid = 'u-pg-handoff-1';
    await createUser(db, uid, 'pg_handoff_1', 'Handoff User');
    await insertCloudDoc(db, {
      id: 'cd-pg-handoff-1',
      userId: uid,
      folderId: null,
      name: 'handoff.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 32,
      contentSha256: 'sha-handoff-v1',
      storageKey: 'u-pg-handoff-1/cd-pg-handoff-1/v1',
    });

    const t0 = Date.now();
    // Initial claim binds T1
    const c1 = await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      contentSha256: 'sha-handoff-v1',
      claimToken: 'tok-pg-1',
      now: t0,
    });
    expect(c1?.ai_summary_claim_token).toBe('tok-pg-1');

    // Concurrent cross-pod handoff CAS rotates tok-pg-1 -> tok-pg-2 for exactly ONE winner
    const [winnerA, winnerB] = await Promise.all([
      claimCloudDocAutoSummaryDispatch(db, {
        docId: 'cd-pg-handoff-1',
        userId: uid,
        contentSha256: 'sha-handoff-v1',
        expectedClaimToken: 'tok-pg-1',
        claimToken: 'tok-pg-2a',
        now: t0 + 100,
      }),
      claimCloudDocAutoSummaryDispatch(db, {
        docId: 'cd-pg-handoff-1',
        userId: uid,
        contentSha256: 'sha-handoff-v1',
        expectedClaimToken: 'tok-pg-1',
        claimToken: 'tok-pg-2b',
        now: t0 + 100,
      }),
    ]);
    const winners = [winnerA, winnerB].filter(Boolean);
    expect(winners).toHaveLength(1);
    const activeToken = winners[0]!.ai_summary_claim_token!;

    // Legacy callback without claimToken MUST be rejected while active claim holds and must NOT clear activeToken
    const legacyWhileClaimed = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      expectedContentSha256: 'sha-handoff-v1',
      aiSummary: 'Stale legacy write',
      now: t0 + 200,
    });
    expect(legacyWhileClaimed).toBeNull();

    // PATCH clear revokes claimToken -> delayed handoff carrying activeToken MUST be rejected
    await updateCloudDocMetadata(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      aiSummary: '',
      aiSummarySource: 'auto',
    });
    const afterPatchHandoff = await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      contentSha256: 'sha-handoff-v1',
      expectedClaimToken: activeToken,
      claimToken: 'tok-pg-3',
      now: t0 + 300,
    });
    expect(afterPatchHandoff).toBeNull();

    // Stale claimless callback after PATCH clear MUST also be rejected
    const staleAfterPatchClear = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      expectedContentSha256: 'sha-handoff-v1',
      aiSummary: 'Stale delayed write after clear',
      now: t0 + 350,
    });
    expect(staleAfterPatchClear).toBeNull();

    // Explicit re-claim with ignoreClearedError succeeds, commits verified summary, and blocks subsequent legacy overwrites
    const reclaimed = await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      contentSha256: 'sha-handoff-v1',
      claimToken: 'v2:tok-pg-4',
      ignoreClearedError: true,
      now: t0 + 360,
    });
    expect(reclaimed?.ai_summary_claim_token).toBe('v2:tok-pg-4');

    const started = await startCloudDocAutoSummaryExecution(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      contentSha256: 'sha-handoff-v1',
      claimToken: 'v2:tok-pg-4',
      now: t0 + 380,
    });
    expect(started?.id).toBe('cd-pg-handoff-1');

    const verified = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      expectedContentSha256: 'sha-handoff-v1',
      claimToken: 'v2:tok-pg-4',
      aiSummary: 'Verified PG summary',
      now: t0 + 400,
    });
    expect(verified?.ai_summary).toBe('Verified PG summary');

    const legacyOverVerified = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-handoff-1',
      userId: uid,
      expectedContentSha256: 'sha-handoff-v1',
      aiSummary: 'Late legacy overwrite',
      now: t0 + 500,
    });
    expect(legacyOverVerified).toBeNull();

    // Rolling upgrade SQL matrix + failCloudDocAutoSummaryDispatchClaim in real PG18:
    await insertCloudDoc(db, {
      id: 'cd-pg-rolling-1',
      userId: uid,
      folderId: null,
      name: 'rolling.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 16,
      contentSha256: 'sha-roll-v1',
      storageKey: 'u-pg-handoff-1/cd-pg-rolling-1/v1',
    });
    // Baseline plain UUID claim + signed legacy writeback succeeds
    await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-rolling-1',
      userId: uid,
      contentSha256: 'sha-roll-v1',
      claimToken: 'plain-baseline-uuid',
      now: t0 + 600,
    });
    const baselineCommit = await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-rolling-1',
      userId: uid,
      expectedContentSha256: 'sha-roll-v1',
      aiSummary: 'Baseline pod summary',
      hasLegacySignedSummaryToken: true,
      now: t0 + 610,
    });
    expect(baselineCommit?.ai_summary).toBe('Baseline pod summary');

    // Active v2 claim -> failCloudDocAutoSummaryDispatchClaim sets ai_summary_error = 'timeout' -> rowToCloudDocItem reports authoritative timeout
    await insertCloudDoc(db, {
      id: 'cd-pg-fail-1',
      userId: uid,
      folderId: null,
      name: 'fail.md',
      ext: '.md',
      mimeType: 'text/markdown',
      sizeBytes: 16,
      contentSha256: 'sha-fail-v1',
      storageKey: 'u-pg-handoff-1/cd-pg-fail-1/v1',
    });
    await claimCloudDocAutoSummaryDispatch(db, {
      docId: 'cd-pg-fail-1',
      userId: uid,
      contentSha256: 'sha-fail-v1',
      claimToken: 'v2:fail-tok-1',
      now: t0 + 700,
    });
    // Legacy signed token must NOT overwrite an active v2 claim
    expect(await applyCloudDocAutoAiSummaryIfUnchanged(db, {
      docId: 'cd-pg-fail-1',
      userId: uid,
      expectedContentSha256: 'sha-fail-v1',
      aiSummary: 'Cannot steal v2 claim',
      hasLegacySignedSummaryToken: true,
      now: t0 + 710,
    })).toBeNull();

    expect(await failCloudDocAutoSummaryDispatchClaim(db, {
      docId: 'cd-pg-fail-1',
      userId: uid,
      contentSha256: 'sha-fail-v1',
      claimToken: 'v2:fail-tok-1',
      reason: 'timeout',
    })).toBe(true);
    const failedRow = await getCloudDocById(db, 'cd-pg-fail-1', uid);
    expect(rowToCloudDocItem(failedRow!, t0 + 720)).toMatchObject({
      aiSummaryPending: false,
      aiSummaryError: 'timeout',
    });
  });
});
