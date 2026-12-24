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
import { DELIVERABLE_ERRORS } from '../../shared/deliverables.js';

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
    'applies 161_deliverables.sql idempotently and enforces snapshots, scope, dedupKey updates, tag ILIKE, origin cohesion, and locked participant isolation',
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
              tags: ['launch', 'path\\sub', 'say"hi', '100%_tag'],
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
              tags: ['launch', 'path\\sub', 'say"hi', '100%_tag'],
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

        // appendItems by dedupKey WITHOUT title deduplicates and appends cleanly.
        const appended = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2000,
          input: {
            dedupKey: 'group:launch-v1',
            appendItems: true,
            items: [
              { kind: 'local_file', name: 'promo.mp4', targetPath: '/out/promo.mp4' },
              { kind: 'cloud_doc', name: 'Release Notes', cloudDocId: 'cdoc_rel_1' },
            ],
          },
        });
        expect(appended.status).toBe('ok');
        if (appended.status !== 'ok') throw new Error('expected ok');
        expect(appended.created).toBe(false);
        expect(appended.deliverable.items).toHaveLength(2);
        // Preserves original message coordinate when origin unchanged and no new eventId sent.
        expect(appended.deliverable.sourceEventId).toBe('evt-10');
        expect(appended.deliverable.sourceEventTs).toBe(999);

        // Metadata-only pin by dedupKey works without title/items; unknown dedupKey fails validation.
        const pinByKey = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2100,
          input: { dedupKey: 'group:launch-v1', pinned: true },
        });
        expect(pinByKey.status).toBe('ok');
        if (pinByKey.status !== 'ok') throw new Error('expected ok');
        expect(pinByKey.deliverable.pinned).toBe(true);
        expect(pinByKey.deliverable.sourceEventId).toBe('evt-10');
        expect(pinByKey.deliverable.sourceEventTs).toBe(999);

        const unknownKey = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2150,
          input: { dedupKey: 'group:missing', pinned: true },
        });
        expect(unknownKey.status).toBe('invalid');

        // Replacing sourceEventId without sourceEventTs clears stale timestamp.
        const newEvent = await updateDeliverable(db, {
          id: c1.deliverable.id,
          userId: 'user-a',
          patch: { sourceEventId: 'evt-20' },
          now: 2200,
        });
        expect(newEvent.status).toBe('ok');
        if (newEvent.status !== 'ok') throw new Error('expected ok');
        expect(newEvent.deliverable.sourceEventId).toBe('evt-20');
        expect(newEvent.deliverable.sourceEventTs).toBeNull();

        // Changing sessionName without a matching sourceEventId clears old event link.
        const movedOrigin = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2300,
          input: { deliverableId: c1.deliverable.id, sessionName: 'deck_new_session' },
        });
        expect(movedOrigin.status).toBe('ok');
        if (movedOrigin.status !== 'ok') throw new Error('expected ok');
        expect(movedOrigin.deliverable.sessionName).toBe('deck_new_session');
        expect(movedOrigin.deliverable.sourceEventId).toBeNull();
        expect(movedOrigin.deliverable.sourceEventTs).toBeNull();

        // Move back for remaining tests.
        await recordDeliverable(db, {
          userId: 'user-a',
          now: 2350,
          input: {
            deliverableId: c1.deliverable.id,
            sessionName: 'deck_proj_brain',
            sourceEventId: 'evt-10',
            sourceEventTs: 999,
            pinned: false,
          },
        });

        // Participant lock check rejects update/delete on moved row.
        const lockedUpdate = await updateDeliverable(db, {
          id: c1.deliverable.id,
          userId: 'user-a',
          patch: { pinned: true },
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_other_session',
        });
        expect(lockedUpdate.status).toBe('forbidden');
        const lockedDelete = await deleteDeliverable(db, {
          id: c1.deliverable.id,
          userId: 'user-a',
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_other_session',
        });
        expect(lockedDelete.status).toBe('forbidden');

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

        // Literal tag search handles backslash, double quote, %, and _ cleanly.
        expect((await listDeliverables(db, { userId: 'user-a', query: 'path\\sub' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);
        expect((await listDeliverables(db, { userId: 'user-a', query: 'say"hi' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);
        expect((await listDeliverables(db, { userId: 'user-a', query: '100%_tag' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);
        expect((await listDeliverables(db, { userId: 'user-a', query: '100XXtag' })).total).toBe(0);

        // Scoped list calls without required coordinates fail closed in DB layer too.
        await expect(listDeliverables(db, { userId: 'user-a', scope: 'session' })).rejects.toThrow(DELIVERABLE_ERRORS.SCOPE_REQUIRED);
        await expect(listDeliverables(db, { userId: 'user-a', scope: 'project' })).rejects.toThrow(DELIVERABLE_ERRORS.SCOPE_REQUIRED);
        await expect(listDeliverables(db, { userId: 'user-a', scope: 'server' })).rejects.toThrow(DELIVERABLE_ERRORS.SCOPE_REQUIRED);

        // MVCC snapshot test: concurrent delete right after parent SELECT must NOT yield 0 items in getDeliverable.
        const origWithConn = db.withConnection.bind(db);
        const writerDb = createDatabase(dbUrl);
        let interleavedDeleteDone = false;
        const wrappedDb = Object.create(db);
        wrappedDb.withConnection = async <T>(fn: (conn: ReturnType<typeof createDatabase>) => Promise<T>) => (
          origWithConn(async (conn) => {
            const origQuery = conn.query.bind(conn);
            conn.query = (async <R>(sql: string, params?: unknown[]) => {
              if (!interleavedDeleteDone && sql.includes('FROM deliverable_items')) {
                interleavedDeleteDone = true;
                await writerDb.execute('DELETE FROM deliverables WHERE id = $1 AND user_id = $2', [c1.deliverable.id, 'user-a']);
              }
              return origQuery<R>(sql, params);
            }) as typeof conn.query;
            return fn(conn);
          })
        );
        try {
          const snapRead = await getDeliverable(wrappedDb, { id: c1.deliverable.id, userId: 'user-a' });
          // REPEATABLE READ snapshot saw the parent AND its 2 consistent items despite concurrent delete committing!
          expect(interleavedDeleteDone).toBe(true);
          expect(snapRead?.items).toHaveLength(2);
        } finally {
          await writerDb.close();
        }
        // Subsequent read confirms delete committed.
        expect(await getDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' })).toBeNull();

        // Record fresh item to verify ON DELETE SET NULL and idempotent delete.
        const fresh = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3000,
          input: {
            title: 'Server History Test',
            serverId: 'srv-1',
            sessionName: 'deck_proj_brain',
            items: [{ kind: 'local_file', name: 'doc.pdf', targetPath: '/out/doc.pdf' }],
          },
        });
        if (fresh.status !== 'ok') throw new Error('expected ok');
        await db.execute('DELETE FROM servers WHERE id = $1', ['srv-1']);
        const afterServerDrop = await getDeliverable(db, { id: fresh.deliverable.id, userId: 'user-a' });
        expect(afterServerDrop?.serverId).toBeNull();
        expect(afterServerDrop?.serverName).toBe('AlphaBox');
        expect(afterServerDrop?.items[0]?.serverId).toBeNull();
        expect(afterServerDrop?.items[0]?.serverName).toBe('AlphaBox');

        // Delete deliverable cascades items and is idempotent.
        expect(await deleteDeliverable(db, { id: fresh.deliverable.id, userId: 'user-a' })).toEqual({ status: 'ok', deleted: true });
        expect(await deleteDeliverable(db, { id: fresh.deliverable.id, userId: 'user-a' })).toEqual({ status: 'ok', deleted: false });
        const orphanCount = await db.queryOne<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM deliverable_items WHERE deliverable_id = $1',
          [fresh.deliverable.id],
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
