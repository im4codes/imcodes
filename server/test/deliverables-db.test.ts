import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/client.js';
import {
  deleteDeliverable,
  getDeliverable,
  listDeliverables,
  recordDeliverable,
  updateDeliverable,
} from '../src/db/deliverables.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_161_PATH = resolve(__dirname, '../src/db/migrations/161_deliverables.sql');

const pgBinDir = [
  '/usr/lib/postgresql/16/bin',
  '/usr/lib/postgresql/17/bin',
  '/usr/lib/postgresql/15/bin',
  '/opt/homebrew/bin',
  '/opt/homebrew/opt/postgresql@16/bin',
  '/usr/local/bin',
].find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')) && existsSync(join(d, 'psql')));

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('deliverables DB & migration 161 on real PostgreSQL', () => {
  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'applies 161_deliverables.sql idempotently and enforces ordering, dedup, search, isolation, and ON DELETE SET NULL',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-deliverables-pg-'));
      tempDirs.push(pgRoot);
      const pgDataDir = join(pgRoot, 'pgdata');
      const pgSockDir = join(pgRoot, 'pgsock');
      const pgLog = join(pgRoot, 'pg.log');
      mkdirSync(pgSockDir, { recursive: true });
      const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };

      execFileSync(join(binDir, 'initdb'), ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
        stdio: 'pipe',
        env: pgEnv,
      });
      execFileSync(
        join(binDir, 'pg_ctl'),
        ['-D', pgDataDir, '-l', pgLog, '-w', '-o', `-k ${pgSockDir} -h ''`, 'start'],
        { stdio: 'pipe', env: pgEnv },
      );

      const psqlExec = (dbName: string, args: string[]) =>
        execFileSync(join(binDir, 'psql'), ['-h', pgSockDir, '-U', 'postgres', '-d', dbName, '-XqAt', '-v', 'ON_ERROR_STOP=1', ...args], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: pgEnv,
        });

      const dbUrl = `postgres://postgres@localhost/test_deliverables?host=${encodeURIComponent(pgSockDir)}`;
      let db: ReturnType<typeof createDatabase> | null = null;
      try {
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_deliverables;']);
        psqlExec('test_deliverables', ['-c', `
          CREATE TABLE users (id TEXT PRIMARY KEY);
          CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT);
          INSERT INTO users (id) VALUES ('user-a'), ('user-b');
          INSERT INTO servers (id, name) VALUES ('srv-1', 'AlphaBox'), ('srv-2', 'BetaBox');
        `]);

        // Run migration twice for idempotency check (including invalid index recovery).
        psqlExec('test_deliverables', ['-f', MIGRATION_161_PATH]);
        psqlExec('test_deliverables', ['-c', `
          UPDATE pg_index SET indisvalid = FALSE
          WHERE indexrelid = 'idx_deliverables_user_order'::regclass;
        `]);
        psqlExec('test_deliverables', ['-f', MIGRATION_161_PATH]);
        const validCount = psqlExec('test_deliverables', ['-c', `
          SELECT COUNT(*) FROM pg_index
          WHERE indexrelid IN (
            'idx_deliverables_user_order'::regclass,
            'idx_deliverables_user_dedup'::regclass,
            'idx_deliverables_user_server_session'::regclass,
            'idx_deliverable_items_deliverable'::regclass,
            'idx_deliverable_items_category'::regclass
          ) AND indisvalid;
        `]).trim();
        expect(validCount).toBe('5');
        expect(readFileSync(MIGRATION_161_PATH, 'utf8')).toContain('imcodes:no-transaction');

        db = createDatabase(dbUrl);

        // Concurrent dedupKey upsert creates exactly one record.
        const [c1, c2] = await Promise.all([
          recordDeliverable(db, {
            userId: 'user-a',
            now: 1000,
            input: {
              title: 'Launch Pack',
              summary: '100%_final\\release',
              tags: ['launch', 'video'],
              dedupKey: 'group:launch-v1',
              serverId: 'srv-1',
              sessionName: 'deck_proj_brain',
              projectDir: '/home/a/proj',
              sourceEventId: 'evt-10',
              sourceEventTs: 999,
              items: [{ kind: 'local_file', name: 'promo.mp4', targetPath: '/out/promo.mp4', sizeBytes: 2048 }],
            },
          }),
          recordDeliverable(db, {
            userId: 'user-a',
            now: 1001,
            input: {
              title: 'Launch Pack',
              summary: '100%_final\\release',
              tags: ['launch', 'video'],
              dedupKey: 'group:launch-v1',
              serverId: 'srv-1',
              sessionName: 'deck_proj_brain',
              projectDir: '/home/a/proj',
              sourceEventId: 'evt-10',
              sourceEventTs: 999,
              items: [{ kind: 'local_file', name: 'promo.mp4', targetPath: '/out/promo.mp4', sizeBytes: 2048 }],
            },
          }),
        ]);
        expect(c1.status).toBe('ok');
        expect(c2.status).toBe('ok');
        if (c1.status !== 'ok' || c2.status !== 'ok') throw new Error('expected ok');
        expect(c1.deliverable.id).toBe(c2.deliverable.id);
        expect(c1.deliverable.serverName).toBe('AlphaBox');
        expect(c1.deliverable.sourceEventId).toBe('evt-10');
        expect(c1.deliverable.sourceEventTs).toBe(999);

        // appendItems deduplicates existing item and adds new cloud_doc item.
        const appended = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2000,
          input: {
            deliverableId: c1.deliverable.id,
            appendItems: true,
            items: [
              { kind: 'local_file', name: 'promo.mp4', targetPath: '/out/promo.mp4' },
              { kind: 'cloud_doc', name: 'Release Notes', cloudDocId: 'cdoc_rel_1' },
            ],
          },
        });
        expect(appended.status).toBe('ok');
        if (appended.status !== 'ok') throw new Error('expected ok');
        expect(appended.deliverable.items).toHaveLength(2);

        // Reject appending beyond 50 items atomically.
        const overflow = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2500,
          input: {
            deliverableId: c1.deliverable.id,
            appendItems: true,
            items: Array.from({ length: 49 }, (_, i) => ({
              kind: 'url' as const,
              name: `url-${i}`,
              targetUrl: `https://example.com/${i}`,
            })),
          },
        });
        expect(overflow.status).toBe('invalid');
        expect((await getDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' }))?.items).toHaveLength(2);

        // Record second deliverable and pin it; add another user's deliverable for isolation check.
        const second = await recordDeliverable(db, {
          userId: 'user-a',
          now: 1500,
          input: {
            title: 'Pinned Doc',
            serverId: 'srv-2',
            sessionName: 'deck_other',
            items: [{ kind: 'cloud_doc', name: 'Deck.pptx', cloudDocId: 'cdoc_deck' }],
          },
        });
        if (second.status !== 'ok') throw new Error('expected ok');
        const pinnedRes = await updateDeliverable(db, {
          id: second.deliverable.id,
          userId: 'user-a',
          patch: { pinned: true },
          now: 3000,
        });
        expect(pinnedRes.status).toBe('ok');

        await recordDeliverable(db, {
          userId: 'user-b',
          now: 4000,
          input: {
            title: 'User B Secret',
            serverId: 'srv-1',
            items: [{ kind: 'url', name: 'Private', targetUrl: 'https://private.example' }],
          },
        });

        // Pinned-first ordering + counts + isolation
        const listed = await listDeliverables(db, { userId: 'user-a', sessionName: 'deck_proj_brain' });
        expect(listed.items.map((d) => d.title)).toEqual(['Pinned Doc', 'Launch Pack']);
        expect(listed.counts).toEqual({ total: 2, pinned: 1, currentSession: 1 });

        // Category filters: bundle vs video
        expect((await listDeliverables(db, { userId: 'user-a', category: 'bundle' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);
        expect((await listDeliverables(db, { userId: 'user-a', category: 'video' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);

        // Escaped ILIKE search matches literal 100%_final\release without wildcard leakage
        expect((await listDeliverables(db, { userId: 'user-a', query: '100%_final\\release' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);
        expect((await listDeliverables(db, { userId: 'user-a', query: '100XXfinal' })).total).toBe(0);
        // Sub-item path/docId search works
        expect((await listDeliverables(db, { userId: 'user-a', query: 'cdoc_rel_1' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);

        // Large page returns empty items with accurate total/totalPages
        const emptyPage = await listDeliverables(db, { userId: 'user-a', page: 9999, pageSize: 10 });
        expect(emptyPage.items).toEqual([]);
        expect(emptyPage.total).toBe(2);
        expect(emptyPage.totalPages).toBe(1);

        // User B cannot read/update/delete User A's deliverable
        expect(await getDeliverable(db, { id: c1.deliverable.id, userId: 'user-b' })).toBeNull();
        expect(await deleteDeliverable(db, { id: c1.deliverable.id, userId: 'user-b' })).toBe(false);

        // Deleting a server preserves historical deliverable record via ON DELETE SET NULL and server_name snapshot
        await db.execute('DELETE FROM servers WHERE id = $1', ['srv-1']);
        const afterServerDrop = await getDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' });
        expect(afterServerDrop?.serverId).toBeNull();
        expect(afterServerDrop?.serverName).toBe('AlphaBox');
        expect(afterServerDrop?.items[0]?.serverId).toBeNull();
        expect(afterServerDrop?.items[0]?.serverName).toBe('AlphaBox');

        // Delete deliverable cascades items and is idempotent
        expect(await deleteDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' })).toBe(true);
        expect(await deleteDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' })).toBe(false);
        const orphanCount = await db.queryOne<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM deliverable_items WHERE deliverable_id = $1',
          [c1.deliverable.id],
        );
        expect(orphanCount?.cnt).toBe(0);
      } finally {
        await db?.close();
        try {
          execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
            stdio: 'pipe',
            env: pgEnv,
          });
        } catch {
          // ignore
        }
      }
    },
    30_000,
  );
});
