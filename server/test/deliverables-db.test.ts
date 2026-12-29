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
import {
  DELIVERABLE_ERRORS,
  DELIVERABLE_FILTER_CATEGORY_LIST,
  normalizeDeliverableTags,
} from '../../shared/deliverables.js';
import { deliverableMcpRecord } from '../../src/daemon/deliverable-mcp-client.js';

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
          CREATE TABLE users (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
          CREATE TABLE servers (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), name TEXT);
          CREATE TABLE teams (id TEXT PRIMARY KEY, owner_id TEXT);
          CREATE TABLE team_members (team_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (team_id, user_id));
          CREATE TABLE machine_groups (id TEXT PRIMARY KEY, server_id TEXT NOT NULL, team_id TEXT NOT NULL);
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL REFERENCES servers(id),
            name TEXT NOT NULL,
            project_name TEXT NOT NULL,
            project_dir TEXT NOT NULL DEFAULT '',
            label TEXT,
            role TEXT NOT NULL,
            agent_type TEXT NOT NULL DEFAULT 'claude-code',
            state TEXT NOT NULL DEFAULT 'stopped',
            created_at BIGINT NOT NULL DEFAULT 0,
            updated_at BIGINT NOT NULL DEFAULT 0,
            UNIQUE (server_id, name)
          );
          CREATE TABLE sub_sessions (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
            type TEXT NOT NULL DEFAULT 'claude-code',
            parent_session TEXT,
            cwd TEXT,
            label TEXT,
            closed_at BIGINT,
            created_at BIGINT NOT NULL DEFAULT 0,
            updated_at BIGINT NOT NULL DEFAULT 0,
            UNIQUE (id, server_id)
          );
          CREATE TABLE server_shares (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
            target_user_id TEXT NOT NULL REFERENCES users(id),
            role TEXT NOT NULL CHECK (role IN ('viewer', 'participant')),
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL,
            expires_at BIGINT,
            revoked_at BIGINT,
            UNIQUE (server_id, target_user_id)
          );
          CREATE TABLE session_shares (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL,
            session_name TEXT NOT NULL,
            target_user_id TEXT NOT NULL REFERENCES users(id),
            role TEXT NOT NULL CHECK (role IN ('viewer', 'participant')),
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL,
            expires_at BIGINT,
            revoked_at BIGINT,
            FOREIGN KEY (server_id, session_name) REFERENCES sessions(server_id, name) ON DELETE CASCADE,
            UNIQUE (server_id, session_name, target_user_id)
          );
          CREATE TABLE sub_session_shares (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL,
            sub_session_id TEXT NOT NULL,
            target_user_id TEXT NOT NULL REFERENCES users(id),
            role TEXT NOT NULL CHECK (role IN ('viewer', 'participant')),
            created_by TEXT NOT NULL REFERENCES users(id),
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL,
            expires_at BIGINT,
            revoked_at BIGINT,
            FOREIGN KEY (sub_session_id, server_id) REFERENCES sub_sessions(id, server_id) ON DELETE CASCADE,
            UNIQUE (server_id, sub_session_id, target_user_id)
          );
          INSERT INTO users (id, status) VALUES ('user-a', 'active'), ('user-b', 'active');
          INSERT INTO servers (id, user_id, name) VALUES ('srv-1', 'user-a', 'AlphaBox'), ('srv-2', 'user-b', 'BetaBox');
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

        // Real deliverableMcpRecord from machine B (with ?serverId=srv-2) preserves machine A origin & event link.
        const dbRef = db;
        const { Hono } = await import('hono');
        const { vi } = await import('vitest');
        vi.doMock('../src/security/authorization.js', () => ({
          requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
            c.set('userId', 'user-a');
            c.set('role', 'member');
            await next();
          },
          resolveServerRole: async () => 'owner',
        }));
        vi.doMock('../src/security/daemon-scope.js', () => ({
          resolveDaemonCallerAuthority: async () => ({
            ok: true,
            kind: 'owner_daemon',
            isDaemon: true,
            userId: 'user-a',
            actorUserId: 'user-a',
            sourceServerId: 'srv-2',
          }),
          daemonScopeFailure: (c: { json: (b: unknown, s: number) => Response }, res: { error: string; status: number }) => (
            c.json({ error: res.error }, res.status)
          ),
        }));
        vi.doMock('../src/routes/timeline-session-access.js', () => ({
          authorizeTimelineSession: async () => ({ ok: true }),
        }));
        const { deliverablesRoutes } = await import('../src/routes/deliverables.js');
        const miniApp = new Hono<{ Bindings: { DB: typeof dbRef } }>();
        miniApp.use('*', async (c, next) => {
          if (!c.env) (c as unknown as { env: { DB: typeof dbRef } }).env = { DB: dbRef };
          else c.env.DB = dbRef;
          await next();
        });
        miniApp.route('/api', deliverablesRoutes);
        const routeFetch: typeof fetch = async (url, init) => (
          miniApp.request(String(url), init)
        );
        const crossRename = await deliverableMcpRecord(
          { dedupKey: 'group:launch-v1', title: 'Launch Pack Renamed From B' },
          { endpoint: { serverId: 'srv-2', workerUrl: 'http://local.test/', token: 'tok' }, fetchImpl: routeFetch },
        );
        expect(crossRename.status).toBe('ok');
        if (crossRename.status !== 'ok') throw new Error('expected ok');
        expect(crossRename.deliverable.serverId).toBe('srv-1');
        expect(crossRename.deliverable.serverName).toBe('AlphaBox');
        expect(crossRename.deliverable.sessionName).toBe('deck_proj_brain');
        expect(crossRename.deliverable.sourceEventId).toBe('evt-10');
        expect(crossRename.deliverable.sourceEventTs).toBe(999);
        expect(crossRename.deliverable.title).toBe('Launch Pack Renamed From B');
        vi.doUnmock('../src/security/authorization.js');
        vi.doUnmock('../src/security/daemon-scope.js');
        vi.doUnmock('../src/routes/timeline-session-access.js');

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

        // Write validation rejects NUL bytes; legacy NUL-escaped / malformed tags_json rows never 500 search.
        expect(normalizeDeliverableTags(['ok', 'bad\0tag'])).toBeNull();
        psqlExec('test_deliverables', ['-c', `
          INSERT INTO deliverables (id, user_id, title, summary, tags_json, source, pinned, created_at, updated_at)
          VALUES
            ('legacy-nul', 'user-a', 'Legacy Nul Row', '', '["good","bad\\u0000tag"]', 'manual', FALSE, 10, 10),
            ('legacy-bad-json', 'user-a', 'Legacy Bad JSON', '', '{not-json', 'manual', FALSE, 11, 11);
        `]);
        expect((await listDeliverables(db, { userId: 'user-a', query: 'Launch' })).items.map((d) => d.id)).toEqual([c1.deliverable.id]);
        expect((await listDeliverables(db, { userId: 'user-a', query: 'Legacy Nul' })).items.map((d) => d.id)).toEqual(['legacy-nul']);
        expect((await listDeliverables(db, { userId: 'user-a', query: 'Legacy Bad' })).items.map((d) => d.id)).toEqual(['legacy-bad-json']);
        // NUL-containing tags_json is skipped safely without crashing or matching normal tag searches.
        expect((await listDeliverables(db, { userId: 'user-a', query: 'good' })).total).toBe(0);
        await db.execute("DELETE FROM deliverables WHERE id IN ('legacy-nul', 'legacy-bad-json')");

        // Locked effective origin auth: partial eventId update authorizes locked row origin; inherited item server is authorized.
        const eventWithoutOrigin = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2550,
          input: {
            title: 'Orphan Event',
            sourceEventId: 'evt-orphan',
            items: [{ kind: 'url', name: 'x', targetUrl: 'https://example.com' }],
          },
        });
        expect(eventWithoutOrigin.status).toBe('invalid');

        let seenOrigin: { serverIds: string[]; linkedOrigin: { serverId: string | null; sessionName: string | null } | null } | null = null;
        const partialEventDenied = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2560,
          input: { dedupKey: 'group:launch-v1', sourceEventId: 'evt-denied' },
          authorizeEffectiveOrigin: async ({ serverIds, linkedOrigin }) => {
            seenOrigin = { serverIds, linkedOrigin };
            return false;
          },
        });
        expect(partialEventDenied.status).toBe('forbidden');
        expect(seenOrigin).toEqual({
          serverIds: [],
          linkedOrigin: { serverId: 'srv-1', sessionName: 'deck_proj_brain' },
        });
        expect((await getDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' }))?.sourceEventId).toBe('evt-10');

        seenOrigin = null;
        const inheritedItemDenied = await updateDeliverable(db, {
          id: c1.deliverable.id,
          userId: 'user-a',
          patch: { items: [{ kind: 'url', name: 'inherited', targetUrl: 'https://example.com/inh' }] },
          authorizeEffectiveOrigin: async ({ serverIds, linkedOrigin }) => {
            seenOrigin = { serverIds, linkedOrigin };
            return false;
          },
        });
        expect(inheritedItemDenied.status).toBe('forbidden');
        expect(seenOrigin).toEqual({ serverIds: ['srv-1'], linkedOrigin: null });
        expect((await getDeliverable(db, { id: c1.deliverable.id, userId: 'user-a' }))?.items).toHaveLength(2);

        // Simulated concurrent session move: PATCH authorizes locked session_name ('deck_moved'), not pre-lock session.
        await recordDeliverable(db, {
          userId: 'user-a',
          now: 2570,
          input: { deliverableId: c1.deliverable.id, sessionName: 'deck_moved' },
        });
        seenOrigin = null;
        const movedSessionPatch = await updateDeliverable(db, {
          id: c1.deliverable.id,
          userId: 'user-a',
          patch: { sourceEventId: 'evt-stale-sess', sourceEventTs: 123 },
          authorizeEffectiveOrigin: async ({ serverIds, linkedOrigin }) => {
            seenOrigin = { serverIds, linkedOrigin };
            return linkedOrigin?.sessionName === 'deck_proj_brain';
          },
        });
        expect(movedSessionPatch.status).toBe('forbidden');
        expect(seenOrigin).toEqual({
          serverIds: [],
          linkedOrigin: { serverId: 'srv-1', sessionName: 'deck_moved' },
        });
        // Restore original session for remaining snapshot test.
        await recordDeliverable(db, {
          userId: 'user-a',
          now: 2580,
          input: { deliverableId: c1.deliverable.id, sessionName: 'deck_proj_brain', sourceEventId: 'evt-10', sourceEventTs: 999 },
        });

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

        // Create with independent sourceEventTs and no sourceEventId preserves timestamp.
        const tsOnlyCreate = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2900,
          input: {
            title: 'Timestamp Only MCP',
            dedupKey: 'group:ts-only-mcp',
            serverId: 'srv-1',
            sessionName: 'deck_proj_brain',
            sourceEventId: null,
            sourceEventTs: 42_000,
            items: [{ kind: 'url', name: 'Report', targetUrl: 'https://im.codes/report' }],
          },
        });
        expect(tsOnlyCreate.status).toBe('ok');
        if (tsOnlyCreate.status !== 'ok') throw new Error('expected ok');
        expect(tsOnlyCreate.deliverable.sourceEventId).toBeNull();
        expect(tsOnlyCreate.deliverable.sourceEventTs).toBe(42_000);

        // Metadata-only update preserves independent timestamp without sourceEventId.
        const tsOnlyPin = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2910,
          input: { dedupKey: 'group:ts-only-mcp', pinned: true },
        });
        expect(tsOnlyPin.status).toBe('ok');
        if (tsOnlyPin.status !== 'ok') throw new Error('expected ok');
        expect(tsOnlyPin.deliverable.sourceEventId).toBeNull();
        expect(tsOnlyPin.deliverable.sourceEventTs).toBe(42_000);

        // Re-delivering same groupKey with an old eventId and new items + explicit sourceEventId: null + new ts
        // clears stale sourceEventId and keeps the new independent timestamp.
        const seedWithOldEvent = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2920,
          input: {
            title: 'Group Re-deliver',
            dedupKey: 'group:redeliver-ts',
            serverId: 'srv-1',
            sessionName: 'deck_proj_brain',
            sourceEventId: 'evt-old-1',
            sourceEventTs: 10_000,
            items: [{ kind: 'url', name: 'Old', targetUrl: 'https://im.codes/old' }],
          },
        });
        if (seedWithOldEvent.status !== 'ok') throw new Error('expected ok');
        const redeliverNullId = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2930,
          input: {
            dedupKey: 'group:redeliver-ts',
            serverId: 'srv-1',
            sessionName: 'deck_proj_brain',
            sourceEventId: null,
            sourceEventTs: 55_000,
            appendItems: true,
            items: [{ kind: 'url', name: 'New', targetUrl: 'https://im.codes/new' }],
          },
        });
        expect(redeliverNullId.status).toBe('ok');
        if (redeliverNullId.status !== 'ok') throw new Error('expected ok');
        expect(redeliverNullId.deliverable.sourceEventId).toBeNull();
        expect(redeliverNullId.deliverable.sourceEventTs).toBe(55_000);

        // Same-groupKey re-delivery from an older daemon omitting sourceEventId while supplying
        // new items + a new sourceEventTs also clears the stale sourceEventId rather than mixing them.
        await updateDeliverable(db, {
          id: seedWithOldEvent.deliverable.id,
          userId: 'user-a',
          now: 2940,
          patch: { sourceEventId: 'evt-old-2', sourceEventTs: 12_000 },
        });
        const redeliverOmittedId = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2950,
          input: {
            dedupKey: 'group:redeliver-ts',
            serverId: 'srv-1',
            sessionName: 'deck_proj_brain',
            sourceEventTs: 66_000,
            items: [{ kind: 'url', name: 'Latest', targetUrl: 'https://im.codes/latest' }],
          },
        });
        expect(redeliverOmittedId.status).toBe('ok');
        if (redeliverOmittedId.status !== 'ok') throw new Error('expected ok');
        expect(redeliverOmittedId.deliverable.sourceEventId).toBeNull();
        expect(redeliverOmittedId.deliverable.sourceEventTs).toBe(66_000);

        // Moving origin with an explicit independent timestamp clears old sourceEventId and keeps new ts.
        const movedWithTs = await recordDeliverable(db, {
          userId: 'user-a',
          now: 2960,
          input: {
            deliverableId: seedWithOldEvent.deliverable.id,
            sessionName: 'deck_other_sess',
            sourceEventTs: 77_000,
          },
        });
        expect(movedWithTs.status).toBe('ok');
        if (movedWithTs.status !== 'ok') throw new Error('expected ok');
        expect(movedWithTs.deliverable.sessionName).toBe('deck_other_sess');
        expect(movedWithTs.deliverable.sourceEventId).toBeNull();
        expect(movedWithTs.deliverable.sourceEventTs).toBe(77_000);

        await deleteDeliverable(db, { id: tsOnlyCreate.deliverable.id, userId: 'user-a' });
        await deleteDeliverable(db, { id: seedWithOldEvent.deliverable.id, userId: 'user-a' });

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

        // Pinned re-delivery refreshes pinnedAt and floats to the top; metadata-only updates preserve pinnedAt.
        const pinOlder = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3100,
          input: {
            title: 'Pinned Older',
            dedupKey: 'group:pin-older',
            pinned: true,
            items: [{ kind: 'url', name: 'Older v1', targetUrl: 'https://im.codes/older-v1' }],
          },
        });
        const pinNewer = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3200,
          input: {
            title: 'Pinned Newer',
            dedupKey: 'group:pin-newer',
            pinned: true,
            items: [{ kind: 'url', name: 'Newer v1', targetUrl: 'https://im.codes/newer-v1' }],
          },
        });
        if (pinOlder.status !== 'ok' || pinNewer.status !== 'ok') throw new Error('expected ok');
        expect((await listDeliverables(db, { userId: 'user-a', pinnedOnly: true })).items.map((d) => d.id))
          .toEqual([pinNewer.deliverable.id, pinOlder.deliverable.id]);

        // Re-deliver with items and omitted pinned refreshes pinnedAt -> moves to top.
        const olderRedeliver = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3300,
          input: {
            dedupKey: 'group:pin-older',
            items: [{ kind: 'url', name: 'Older v2', targetUrl: 'https://im.codes/older-v2' }],
          },
        });
        if (olderRedeliver.status !== 'ok') throw new Error('expected ok');
        expect(olderRedeliver.deliverable.pinned).toBe(true);
        expect(olderRedeliver.deliverable.pinnedAt).toBe(3300);
        expect((await listDeliverables(db, { userId: 'user-a', pinnedOnly: true })).items.map((d) => d.id))
          .toEqual([pinOlder.deliverable.id, pinNewer.deliverable.id]);

        // Re-deliver with items and explicit pinned: true refreshes pinnedAt -> moves to top.
        const newerRedeliver = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3400,
          input: {
            dedupKey: 'group:pin-newer',
            pinned: true,
            items: [{ kind: 'url', name: 'Newer v2', targetUrl: 'https://im.codes/newer-v2' }],
          },
        });
        if (newerRedeliver.status !== 'ok') throw new Error('expected ok');
        expect(newerRedeliver.deliverable.pinned).toBe(true);
        expect(newerRedeliver.deliverable.pinnedAt).toBe(3400);
        expect((await listDeliverables(db, { userId: 'user-a', pinnedOnly: true })).items.map((d) => d.id))
          .toEqual([pinNewer.deliverable.id, pinOlder.deliverable.id]);

        // Pure metadata updates (no items, including re-passing pinned: true) preserve existing pinnedAt & order.
        const olderMetaOnly = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3500,
          input: { dedupKey: 'group:pin-older', title: 'Pinned Older Renamed', tags: ['v2'], pinned: true },
        });
        if (olderMetaOnly.status !== 'ok') throw new Error('expected ok');
        expect(olderMetaOnly.deliverable.pinnedAt).toBe(3300);
        expect((await listDeliverables(db, { userId: 'user-a', pinnedOnly: true })).items.map((d) => d.id))
          .toEqual([pinNewer.deliverable.id, pinOlder.deliverable.id]);

        // Explicit pinned: false with items unpins and clears pinnedAt to null.
        const newerUnpin = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3600,
          input: {
            dedupKey: 'group:pin-newer',
            pinned: false,
            items: [{ kind: 'url', name: 'Newer v3', targetUrl: 'https://im.codes/newer-v3' }],
          },
        });
        if (newerUnpin.status !== 'ok') throw new Error('expected ok');
        expect(newerUnpin.deliverable.pinned).toBe(false);
        expect(newerUnpin.deliverable.pinnedAt).toBeNull();

        // Updating an unpinned deliverable with items and omitted pinned keeps it unpinned.
        const newerStillUnpinned = await recordDeliverable(db, {
          userId: 'user-a',
          now: 3700,
          input: {
            dedupKey: 'group:pin-newer',
            items: [{ kind: 'url', name: 'Newer v4', targetUrl: 'https://im.codes/newer-v4' }],
          },
        });
        if (newerStillUnpinned.status !== 'ok') throw new Error('expected ok');
        expect(newerStillUnpinned.deliverable.pinned).toBe(false);
        expect(newerStillUnpinned.deliverable.pinnedAt).toBeNull();

        await deleteDeliverable(db, { id: pinOlder.deliverable.id, userId: 'user-a' });
        await deleteDeliverable(db, { id: pinNewer.deliverable.id, userId: 'user-a' });

        // Delete deliverable cascades items and is idempotent.
        expect(await deleteDeliverable(db, { id: fresh.deliverable.id, userId: 'user-a' })).toEqual({ status: 'ok', deleted: true });
        expect(await deleteDeliverable(db, { id: fresh.deliverable.id, userId: 'user-a' })).toEqual({ status: 'ok', deleted: false });
        const orphanCount = await db.queryOne<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM deliverable_items WHERE deliverable_id = $1',
          [fresh.deliverable.id],
        );
        expect(orphanCount?.cnt).toBe(0);

        // byCategory counts on a dedicated user: empty state, multi-file bundle deduplication,
        // cross-category counting, active category invariance, scope/pinnedOnly/query/restrict* isolation.
        await db.execute("INSERT INTO users (id) VALUES ('user-counts')");
        await db.execute("INSERT INTO servers (id, name) VALUES ('srv-c1', 'CBox1'), ('srv-c2', 'CBox2')");
        const zeroByCategory = Object.fromEntries(DELIVERABLE_FILTER_CATEGORY_LIST.map((c) => [c, 0]));

        const emptyList = await listDeliverables(db, { userId: 'user-counts' });
        expect(emptyList.total).toBe(0);
        expect(emptyList.counts.byCategory).toEqual(zeroByCategory);

        // Bundle with 3 images + 1 video in srv-c1 / deck_alpha / pinned=true
        const multiBundle = await recordDeliverable(db, {
          userId: 'user-counts',
          now: 4000,
          input: {
            title: 'Alpha Media Pack',
            serverId: 'srv-c1',
            sessionName: 'deck_alpha',
            projectDir: '/proj/alpha',
            pinned: true,
            items: [
              { kind: 'local_file', name: 'a1.png', targetPath: '/alpha/a1.png' },
              { kind: 'local_file', name: 'a2.jpg', targetPath: '/alpha/a2.jpg' },
              { kind: 'local_file', name: 'a3.webp', targetPath: '/alpha/a3.webp' },
              { kind: 'local_file', name: 'clip.mp4', targetPath: '/alpha/clip.mp4' },
            ],
          },
        });
        // Single video in srv-c1 / deck_beta / pinned=false
        await recordDeliverable(db, {
          userId: 'user-counts',
          now: 4010,
          input: {
            title: 'Beta Demo Video',
            serverId: 'srv-c1',
            sessionName: 'deck_beta',
            projectDir: '/proj/beta',
            pinned: false,
            items: [{ kind: 'local_file', name: 'demo.mov', targetPath: '/beta/demo.mov' }],
          },
        });
        // Single image on another server srv-c2 / deck_gamma / pinned=false
        await recordDeliverable(db, {
          userId: 'user-counts',
          now: 4020,
          input: {
            title: 'Gamma Poster',
            serverId: 'srv-c2',
            sessionName: 'deck_gamma',
            projectDir: '/proj/gamma',
            pinned: false,
            items: [{ kind: 'local_file', name: 'poster.png', targetPath: '/gamma/poster.png' }],
          },
        });
        if (multiBundle.status !== 'ok') throw new Error('expected ok');

        const allCounts = await listDeliverables(db, { userId: 'user-counts' });
        expect(allCounts.counts.total).toBe(3);
        expect(allCounts.counts.pinned).toBe(1);
        expect(allCounts.counts.byCategory).toEqual({
          ...zeroByCategory,
          all: 3,
          bundle: 1,
          image: 2, // 1 for 3-image bundle (deduped) + 1 for Gamma Poster
          video: 2, // 1 for bundle + 1 for Beta Demo Video
        });

        // Selecting category=video keeps other categories intact and matches total.
        const videoFiltered = await listDeliverables(db, { userId: 'user-counts', category: 'video' });
        expect(videoFiltered.total).toBe(2);
        expect(videoFiltered.counts.byCategory).toEqual(allCounts.counts.byCategory);
        expect(videoFiltered.counts.byCategory?.image).toBe(2);
        expect(videoFiltered.counts.byCategory?.video).toBe(videoFiltered.total);

        // pinnedOnly=true scopes byCategory strictly to pinned deliverables.
        const pinnedCounts = await listDeliverables(db, { userId: 'user-counts', pinnedOnly: true });
        expect(pinnedCounts.counts.byCategory).toEqual({
          ...zeroByCategory,
          all: 1,
          bundle: 1,
          image: 1,
          video: 1,
        });

        // query scopes byCategory strictly to matched deliverables even while category=video is selected.
        const queryCounts = await listDeliverables(db, {
          userId: 'user-counts',
          category: 'video',
          query: 'NoSuchDeliverableXYZ',
        });
        expect(queryCounts.total).toBe(0);
        expect(queryCounts.counts.byCategory).toEqual(zeroByCategory);
        const queryPoster = await listDeliverables(db, {
          userId: 'user-counts',
          category: 'video',
          query: 'Poster',
        });
        expect(queryPoster.total).toBe(0);
        expect(queryPoster.counts.byCategory).toEqual({
          ...zeroByCategory,
          all: 1,
          image: 1,
        });

        // scope=project and restrictServerId/restrictSessionName isolate counts completely.
        const projectCounts = await listDeliverables(db, {
          userId: 'user-counts',
          scope: 'project',
          projectDir: '/proj/beta',
        });
        expect(projectCounts.counts.byCategory).toEqual({
          ...zeroByCategory,
          all: 1,
          video: 1,
        });
        const restrictedServer = await listDeliverables(db, {
          userId: 'user-counts',
          restrictServerId: 'srv-c2',
        });
        expect(restrictedServer.counts.byCategory).toEqual({
          ...zeroByCategory,
          all: 1,
          image: 1,
        });
        const restrictedSession = await listDeliverables(db, {
          userId: 'user-counts',
          restrictServerId: 'srv-c1',
          restrictSessionName: 'deck_beta',
        });
        expect(restrictedSession.counts.byCategory).toEqual({
          ...zeroByCategory,
          all: 1,
          video: 1,
        });
        // Unrelated user-b never sees user-counts rows.
        expect((await listDeliverables(db, { userId: 'user-b' })).counts.byCategory?.all).toBe(0);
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
