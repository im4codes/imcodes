import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/client.js';
import { getGlobalTaskSummaryForServerTask, upsertGlobalTaskSummary } from '../src/db/global-task-summaries.js';
import { deleteServer } from '../src/db/queries.js';
import {
  batchMarkWorkReportsRead,
  createOrUpsertWorkReport,
  deleteWorkReport,
  getWorkReport,
  listWorkReports,
  listWorkReportsForExport,
  updateWorkReport,
} from '../src/db/work-reports.js';
import { generateWorkReportDigest } from '../src/work-reports/digest.js';
import { makeHistoricalServerFilterKey } from '../../shared/work-reports.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_161_PATH = resolve(__dirname, '../src/db/migrations/161_deliverables.sql');
const MIGRATION_167_PATH = resolve(__dirname, '../src/db/migrations/167_work_reports.sql');
const MIGRATION_169_PATH = resolve(__dirname, '../src/db/migrations/169_cleanup_cron_noise_work_reports.sql');
const MIGRATION_173_PATH = resolve(__dirname, '../src/db/migrations/173_cleanup_task_pair_noise_work_reports.sql');
const GLOBAL_TASK_SUMMARY_MIGRATIONS = [
  '111_global_task_pair_summaries.sql',
  '113_global_task_pair_summary_times.sql',
  '114_global_task_pair_summary_models.sql',
  '118_global_task_pair_summary_last_audit.sql',
  '127_global_task_pair_summary_scheduling.sql',
  '151_global_task_pair_checklist_items.sql',
].map((name) => resolve(__dirname, `../src/db/migrations/${name}`));

const pgBinDir = [
  '/usr/lib/postgresql/18/bin',
  '/usr/lib/postgresql/17/bin',
  '/usr/lib/postgresql/16/bin',
  '/opt/homebrew/bin',
  '/opt/homebrew/opt/postgresql@16/bin',
  '/usr/local/bin',
].find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')) && existsSync(join(d, 'psql')));

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('work_reports DB & migration 167 on real PostgreSQL', () => {
  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'applies 167_work_reports.sql idempotently, recovers invalid index, enforces search/JSON safety, dedup, cross-tenant deliverable isolation, and read-only viewer privacy',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-work-reports-pg-'));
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

      const dbUrl = `postgres://postgres@localhost/test_work_reports?host=${encodeURIComponent(pgSockDir)}`;
      let db: ReturnType<typeof createDatabase> | null = null;
      try {
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_work_reports;']);
        psqlExec('test_work_reports', ['-c', `
          CREATE TABLE users (id TEXT PRIMARY KEY);
          CREATE TABLE servers (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), name TEXT);
          CREATE TABLE sessions (
            server_id TEXT NOT NULL,
            name TEXT NOT NULL,
            project_name TEXT NOT NULL DEFAULT '',
            project_dir TEXT NOT NULL DEFAULT '',
            label TEXT,
            PRIMARY KEY (server_id, name)
          );
          CREATE TABLE sub_sessions (
            id TEXT NOT NULL,
            server_id TEXT NOT NULL,
            type TEXT NOT NULL DEFAULT 'claude-code',
            cwd TEXT,
            label TEXT,
            parent_session TEXT,
            PRIMARY KEY (id, server_id)
          );
          INSERT INTO users (id) VALUES ('user-a'), ('user-b'), ('user-c');
          INSERT INTO servers (id, user_id, name) VALUES
            ('srv-1', 'user-a', 'AlphaBox'),
            ('srv-2', 'user-b', 'BetaBox');
          INSERT INTO sessions (server_id, name, project_name, project_dir, label) VALUES
            ('srv-1', 'deck_u5bf9_u63a5_brain', '对接', '/home/k/codes/对接', '对接总控');
          INSERT INTO sub_sessions (id, server_id, type, cwd, label, parent_session) VALUES
            ('pair_xyz', 'srv-1', 'codex', '/home/k/codes/对接', NULL, 'deck_u5bf9_u63a5_brain');
        `]);
        psqlExec('test_work_reports', ['-f', MIGRATION_161_PATH]);
        // Apply 167 twice to prove idempotency, and run 169 safely on empty table
        psqlExec('test_work_reports', ['-f', MIGRATION_167_PATH]);
        psqlExec('test_work_reports', ['-f', MIGRATION_167_PATH]);
        psqlExec('test_work_reports', ['-f', MIGRATION_169_PATH]);
        psqlExec('test_work_reports', ['-f', MIGRATION_173_PATH]);
        for (const migPath of GLOBAL_TASK_SUMMARY_MIGRATIONS) {
          psqlExec('test_work_reports', ['-f', migPath]);
        }

        // Verify subject index exists and is valid, and migration 167 recovers cleanly if invalidated
        const validBefore = psqlExec('test_work_reports', ['-c', `
          SELECT indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = 'idx_work_reports_user_subject';
        `]).trim();
        expect(validBefore).toBe('t');
        psqlExec('test_work_reports', ['-c', `
          UPDATE pg_index SET indisvalid = FALSE
           WHERE indexrelid = 'idx_work_reports_user_subject'::regclass;
        `]);
        const sql167 = readFileSync(MIGRATION_167_PATH, 'utf8');
        expect(sql167).toContain('-- imcodes:no-transaction');
        psqlExec('test_work_reports', ['-f', MIGRATION_167_PATH]);
        const validAfter = psqlExec('test_work_reports', ['-c', `
          SELECT indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = 'idx_work_reports_user_subject';
        `]).trim();
        expect(validAfter).toBe('t');

        // Seed deliverables owned by user-a and user-b
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO deliverables (id, user_id, title, summary, created_at, updated_at) VALUES
            ('del-a1', 'user-a', 'Q4_100% Launch Deck', 'Summary', 1000, 1000),
            ('del-b1', 'user-b', 'Secret B Deck', 'Summary', 1000, 1000);
          INSERT INTO deliverable_items (id, deliverable_id, sort_order, kind, name, created_at) VALUES
            ('di-a1', 'del-a1', 0, 'local_file', 'final_cut\\v2.mp4', 1000);
        `]);

        db = createDatabase(dbUrl);
        const now = Date.now();

        // 1. Cross-tenant deliverable attachment blocked
        const badDel = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: { title: 'Steal deliverable', deliverableIds: ['del-b1'] },
        });
        expect(badDel.status).toBe('deliverable_forbidden');

        // 2. Create report for user-a linked to del-a1 + private userNote + subjectKind/subjectId
        const createdA = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'task_pair:srv-1:t1:done',
            serverId: 'srv-1',
            projectName: 'alpha',
            sourceKind: 'task_pair',
            subjectKind: 'ticket',
            subjectId: 'TK-9',
            category: 'task_result',
            outcome: 'success',
            title: 'Alpha release done',
            summary: '100%_clean\\ship',
            structuredBody: {
              metrics: [{ label: 'Coverage', value: '98%', tone: 'positive' }],
              risksOrDecisions: ['Confirm rollout window'],
            },
            deliverableIds: ['del-a1'],
            tags: ['release', '100%_ok'],
            userNote: 'SUPER_PRIVATE_OWNER_NOTE',
            reportedAt: now,
          },
        });
        expect(createdA.status).toBe('ok');
        if (createdA.status !== 'ok') return;
        expect(createdA.created).toBe(true);
        expect(createdA.report.linkedDeliverables).toHaveLength(1);
        expect(createdA.report.subjectKind).toBe('ticket');
        expect(createdA.report.subjectId).toBe('TK-9');

        // Mark read & star, then replay identical dedupKey => preserves read/star/note & updated=false
        await updateWorkReport(db, {
          id: createdA.report.id,
          userId: 'user-a',
          patch: { reviewStatus: 'read', starred: true },
        });
        const replay = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          resetUnreadOnChange: true,
          input: {
            dedupKey: 'task_pair:srv-1:t1:done',
            serverId: 'srv-1',
            projectName: 'alpha',
            sourceKind: 'task_pair',
            subjectKind: 'ticket',
            subjectId: 'TK-9',
            category: 'task_result',
            outcome: 'success',
            title: 'Alpha release done',
            summary: '100%_clean\\ship',
            structuredBody: {
              metrics: [{ label: 'Coverage', value: '98%', tone: 'positive' }],
              risksOrDecisions: ['Confirm rollout window'],
            },
            deliverableIds: ['del-a1'],
            tags: ['release', '100%_ok'],
            reportedAt: now + 5000,
          },
        });
        expect(replay.status).toBe('ok');
        if (replay.status === 'ok') {
          expect(replay.created).toBe(false);
          expect(replay.updated).toBe(false);
          expect(replay.report.reviewStatus).toBe('read');
          expect(replay.report.starred).toBe(true);
          expect(replay.report.userNote).toBe('SUPER_PRIVATE_OWNER_NOTE');
        }

        // Insert a legacy row with corrupted JSON fields — search must still succeed without throwing
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO work_reports (
            id, user_id, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, reported_at, created_at, updated_at
          ) VALUES (
            'wr_corrupt', 'user-a', 'mcp', 'task_result', 'partial', 'Legacy row', 'Old summary',
            '{not-json', 'not-array', 'broken-tags', ${now - 86_400_000 * 2}, ${now}, ${now}
          );
        `]);

        // Search with SQL LIKE wildcards (% _ \) matches exact literal text & linked deliverable item name
        const wildSearch = await listWorkReports(db, { userId: 'user-a', q: 'final_cut\\v2' });
        expect(wildSearch.total).toBe(1);
        expect(wildSearch.items[0]!.id).toBe(createdA.report.id);

        const pctSearch = await listWorkReports(db, { userId: 'user-a', q: '100%_ok' });
        expect(pctSearch.total).toBe(1);
        expect(pctSearch.items[0]!.id).toBe(createdA.report.id);

        const subjSearch = await listWorkReports(db, { userId: 'user-a', subjectKind: 'ticket', subjectId: 'TK-9' });
        expect(subjSearch.total).toBe(1);

        // Strict needsDecision purity: success/task_result with risksOrDecisions notes does NOT count as needsDecision!
        const decisionFilter = await listWorkReports(db, { userId: 'user-a', needsDecisionOnly: true });
        expect(decisionFilter.total).toBe(0);
        expect(decisionFilter.counts.needsDecision).toBe(0);
        expect(decisionFilter.counts.total).toBe(2);
        expect(decisionFilter.counts.todayDone).toBe(1);
        expect(decisionFilter.groups).toEqual([]); // uncluttered when no plugin extra access

        // Cross-tenant isolation WITHOUT plugin extra access
        const deniedB = await getWorkReport(db, { id: createdA.report.id, userId: 'user-b' });
        expect(deniedB).toBeNull();
        const listBEmpty = await listWorkReports(db, { userId: 'user-b', scope: 'all' });
        expect(listBEmpty.total).toBe(0);

        // With read-only viewer extra access grant: user-b can read user-a's report,
        // user_note is redacted, searching private user_note finds 0, linked deliverable still hydrates
        // (scoped to owner user-a), and PATCH/DELETE return 'forbidden'!
        const extraGrant = [{
          ownerUserId: 'user-a',
          ownerDisplayName: 'Alice',
          groupId: 'grp-eng',
          groupName: 'Engineering',
          role: 'viewer' as const,
        }];
        const viewerList = await listWorkReports(db, {
          userId: 'user-b',
          scope: 'group',
          groupId: 'grp-eng',
          extraAccess: extraGrant,
        });
        expect(viewerList.total).toBe(2);
        expect(viewerList.groups).toEqual([{ groupId: 'grp-eng', groupName: 'Engineering', count: 2 }]);
        const viewedA = viewerList.items.find((r) => r.id === createdA.report.id)!;
        expect(viewedA.accessRole).toBe('viewer');
        expect(viewedA.ownerDisplayName).toBe('Alice');
        expect(viewedA.groupId).toBe('grp-eng');
        expect(viewedA.userNote).toBe('');
        expect(viewedA.starred).toBe(false);
        expect(viewedA.linkedDeliverables).toHaveLength(1);
        expect(viewedA.linkedDeliverables[0]!.id).toBe('del-a1');

        // Viewer CANNOT probe owner's private userNote via q search
        const noteProbe = await listWorkReports(db, {
          userId: 'user-b',
          scope: 'all',
          q: 'SUPER_PRIVATE_OWNER_NOTE',
          extraAccess: extraGrant,
        });
        expect(noteProbe.total).toBe(0);

        // Owner CAN search own userNote
        const ownerNoteSearch = await listWorkReports(db, {
          userId: 'user-a',
          q: 'SUPER_PRIVATE_OWNER_NOTE',
        });
        expect(ownerNoteSearch.total).toBe(1);

        // Viewer PATCH / DELETE / batchMarkRead isolation
        expect((await updateWorkReport(db, {
          id: createdA.report.id,
          userId: 'user-b',
          patch: { userNote: 'hacked' },
          extraAccess: extraGrant,
        })).status).toBe('forbidden');
        expect(await deleteWorkReport(db, {
          id: createdA.report.id,
          userId: 'user-b',
          extraAccess: extraGrant,
        })).toBe('forbidden');
        const batchByViewer = await batchMarkWorkReportsRead(db, {
          userId: 'user-b',
          input: { ids: ['wr_corrupt'], filter: { scope: 'all' } },
        });
        expect(batchByViewer.updatedCount).toBe(0);
        const stillUnread = await getWorkReport(db, { id: 'wr_corrupt', userId: 'user-a' });
        expect(stillUnread?.reviewStatus).toBe('unread');

        // Unauthorized groupId fails closed
        const badGroup = await listWorkReports(db, {
          userId: 'user-b',
          scope: 'group',
          groupId: 'grp-unknown',
          extraAccess: extraGrant,
        });
        expect(badGroup.total).toBe(0);

        // Finding 3 regression: caller (user-a) HAS unread row wr_corrupt;
        // explicit empty ids, other-owner filter, and unauthorized group filter must update 0 rows!
        expect((await batchMarkWorkReportsRead(db, {
          userId: 'user-a',
          input: { ids: [] },
        })).updatedCount).toBe(0);
        expect((await batchMarkWorkReportsRead(db, {
          userId: 'user-a',
          input: { filter: { ownerUserId: 'user-b' } },
        })).updatedCount).toBe(0);
        expect((await batchMarkWorkReportsRead(db, {
          userId: 'user-a',
          input: { filter: { scope: 'group', groupId: 'grp-eng' } },
        })).updatedCount).toBe(0);
        expect((await getWorkReport(db, { id: 'wr_corrupt', userId: 'user-a' }))?.reviewStatus).toBe('unread');
        // Unfiltered batch-read still marks caller's own unread row read!
        expect((await batchMarkWorkReportsRead(db, {
          userId: 'user-a',
          input: {},
        })).updatedCount).toBe(1);
        expect((await getWorkReport(db, { id: 'wr_corrupt', userId: 'user-a' }))?.reviewStatus).toBe('read');

        // Finding 5 regression on real PG: 205 non-digest reports (oldest 1 is blocked) + 1 prior digest.
        // Digest KPIs MUST count ALL 205 non-digest rows (no LIMIT 200 truncation!) and separate custom windows.
        const winStart = 1_700_000_000_000;
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO work_reports (
            id, user_id, project_name, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, reported_at, created_at, updated_at
          )
          SELECT
            'wr_bulk_' || gs,
            'user-c',
            'scale-proj',
            'task_pair',
            CASE WHEN gs = 1 THEN 'decision_request' ELSE 'task_result' END,
            CASE WHEN gs = 1 THEN 'blocked' ELSE 'success' END,
            'Bulk report #' || gs,
            '',
            '{}',
            '[]',
            '[]',
            ${winStart} + gs * 1000,
            ${winStart},
            ${winStart}
          FROM generate_series(1, 205) AS gs;
          INSERT INTO work_reports (
            id, user_id, project_name, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, reported_at, created_at, updated_at
          ) VALUES (
            'wr_bulk_digest_old', 'user-c', 'scale-proj', 'digest', 'digest', 'success', 'Old Digest', '',
            '{}', '[]', '[]', ${winStart + 206_000}, ${winStart}, ${winStart}
          );
        `]);
        const fullDigest = await generateWorkReportDigest(db, {
          userId: 'user-c',
          input: { period: 'custom', fromTs: winStart, toTs: winStart + 300_000 },
        });
        expect(fullDigest.status).toBe('ok');
        if (fullDigest.status === 'ok') {
          expect(fullDigest.sourceCount).toBe(205);
          expect(fullDigest.report.outcome).toBe('blocked');
          expect(fullDigest.report.structuredBody.metrics).toEqual(expect.arrayContaining([
            { label: 'Total', value: '205', tone: 'neutral' },
            { label: 'Completed', value: '204', tone: 'positive' },
            { label: 'Decisions', value: '1', tone: 'warning' },
          ]));
        }
        // Same-day distinct custom windows produce distinct digest rows (no collision!)
        const customB = await generateWorkReportDigest(db, {
          userId: 'user-c',
          input: { period: 'custom', fromTs: winStart + 10_000, toTs: winStart + 50_000 },
        });
        expect(customB.status).toBe('ok');
        if (fullDigest.status === 'ok' && customB.status === 'ok') {
          expect(customB.report.id).not.toBe(fullDigest.report.id);
        }

        // Round 2 P0 regression on real PG: digest picks the exact 20 most recent distinct deliverables
        // deterministically (WITH ORDINALITY + DISTINCT ON), even with reverse ID order and duplicates.
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO users (id) VALUES ('user-d');
          INSERT INTO deliverables (id, user_id, title, summary, created_at, updated_at)
          SELECT
            'del_r_' || LPAD(gs::text, 2, '0'),
            'user-d',
            'Deliverable ' || gs,
            '',
            ${winStart},
            ${winStart}
          FROM generate_series(1, 22) AS gs;
          -- Newest report carries del_r_22 (highest ID) AND duplicate del_r_21; oldest carries del_r_01 & del_r_02.
          INSERT INTO work_reports (
            id, user_id, project_name, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, reported_at, created_at, updated_at
          )
          SELECT
            'wr_ord_' || LPAD(gs::text, 2, '0'),
            'user-d',
            'ord-proj',
            'task_pair',
            'task_result',
            'success',
            'Order Report ' || gs,
            '',
            '{}',
            CASE
              WHEN gs = 22 THEN '["del_r_22","del_r_22","del_r_21"]'
              WHEN gs = 1 THEN '["del_r_01","del_r_22"]'
              ELSE '["del_r_' || LPAD(gs::text, 2, '0') || '"]'
            END,
            '[]',
            ${winStart} + gs * 1000,
            ${winStart},
            ${winStart}
          FROM generate_series(1, 22) AS gs;
        `]);
        const expectedLatest20 = Array.from({ length: 20 }, (_, i) => `del_r_${String(22 - i).padStart(2, '0')}`);
        const d1 = await generateWorkReportDigest(db, {
          userId: 'user-d',
          input: { period: 'custom', fromTs: winStart, toTs: winStart + 30_000 },
        });
        const d2 = await generateWorkReportDigest(db, {
          userId: 'user-d',
          input: { period: 'custom', fromTs: winStart, toTs: winStart + 30_000 },
        });
        expect(d1.status).toBe('ok');
        expect(d2.status).toBe('ok');
        if (d1.status === 'ok' && d2.status === 'ok') {
          expect(d1.report.deliverableIds).toEqual(expectedLatest20);
          expect(d2.report.deliverableIds).toEqual(expectedLatest20);
          expect(d1.report.id).toBe(d2.report.id);
          expect(d1.report.deliverableIds).not.toContain('del_r_01');
          expect(d1.report.deliverableIds).not.toContain('del_r_02');
        }

        // Concurrent dedup upsert produces exactly 1 row
        const concurrent = await Promise.all(
          Array.from({ length: 4 }, () =>
            createOrUpsertWorkReport(db!, {
              userId: 'user-a',
              input: {
                dedupKey: 'concurrent:k1',
                title: 'Concurrent report',
                summary: 'Same key',
              },
            }),
          ),
        );
        expect(concurrent.every((r) => r.status === 'ok')).toBe(true);
        const dedupCount = psqlExec('test_work_reports', ['-c', `SELECT COUNT(*) FROM work_reports WHERE dedup_key = 'concurrent:k1';`]).trim();
        expect(dedupCount).toBe('1');

        // Real-PG check: strict needsDecision purity (failed alert != decision; blocked/decision_request == decision)
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO users (id) VALUES ('user-purity');
          INSERT INTO work_reports (
            id, user_id, server_id, server_name, session_name, session_label, project_name,
            source_kind, category, outcome, title, summary, structured_body_json, deliverable_ids_json,
            tags_json, dedup_key, reported_at, created_at, updated_at
          ) VALUES
            ('wr_p_success_note', 'user-purity', 'srv-1', 'AlphaBox', 'deck_u5bf9_u63a5_brain', NULL, 'u5bf9_u63a5', 'mcp', 'task_result', 'success', 'Done with note', '', '{"risksOrDecisions":["FYI note only"]}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr_p_failed', 'user-purity', 'srv-1', 'AlphaBox', 'deck_sub_pair_xyz', NULL, NULL, 'mcp', 'incident_alert', 'failed', 'Alert failed', '', '{"risksOrDecisions":["Crash log"]}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr_p_blocked', 'user-purity', 'srv-1', 'AlphaBox', 'deck_u5bf9_u63a5_w1', 'deck_u5bf9_u63a5_w1', NULL, 'task_pair', 'task_result', 'blocked', 'Blocked task', '', '{}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr_p_decision', 'user-purity', 'srv-1', 'AlphaBox', NULL, NULL, 'ops', 'mcp', 'decision_request', 'attention', 'Approve deploy', '', '{}', '[]', '[]', NULL, ${now}, ${now}, ${now});
        `]);
        const purityList = await listWorkReports(db, { userId: 'user-purity' });
        expect(purityList.counts.needsDecision).toBe(2);
        const purityFiltered = await listWorkReports(db, { userId: 'user-purity', needsDecisionOnly: true });
        expect(purityFiltered.items.map((r) => r.id).sort()).toEqual(['wr_p_blocked', 'wr_p_decision']);
        // Archiving one blocked report removes it from both needsDecision count and filter.
        await updateWorkReport(db, {
          userId: 'user-purity',
          id: 'wr_p_blocked',
          patch: { reviewStatus: 'archived' },
        });
        const purityAfterArchive = await listWorkReports(db, { userId: 'user-purity', needsDecisionOnly: true });
        expect(purityAfterArchive.counts.needsDecision).toBe(1);
        expect(purityAfterArchive.items.map((r) => r.id)).toEqual(['wr_p_decision']);
        // Restore so subsequent purityDigest assertions stay identical.
        await updateWorkReport(db, {
          userId: 'user-purity',
          id: 'wr_p_blocked',
          patch: { reviewStatus: 'read' },
        });
        // Legacy raw deck_* / encoded slug rows hydrate to readable labels without raw deck_ prefix
        const byId = new Map(purityList.items.map((r) => [r.id, r]));
        expect(byId.get('wr_p_success_note')?.sessionLabel).toBe('对接总控');
        expect(byId.get('wr_p_success_note')?.projectName).toBe('对接');
        expect(byId.get('wr_p_failed')?.sessionLabel).toBe('对接总控 · codex');
        expect(byId.get('wr_p_blocked')?.sessionLabel).toBe('对接 · w1');
        // Digest KPIs match pure needsDecision & omit ordinary failed alerts from risksOrDecisions
        const purityDigest = await generateWorkReportDigest(db, {
          userId: 'user-purity',
          input: { period: 'custom', fromTs: now - 10_000, toTs: now + 10_000 },
        });
        expect(purityDigest.status).toBe('ok');
        if (purityDigest.status === 'ok') {
          expect(purityDigest.report.structuredBody.metrics).toEqual(expect.arrayContaining([
            { label: 'Decisions', value: '2', tone: 'warning' },
            { label: 'Failures', value: '2', tone: 'danger' },
          ]));
          expect(purityDigest.report.structuredBody.risksOrDecisions).toEqual(
            expect.arrayContaining(['[blocked] Blocked task', '[attention] Approve deploy']),
          );
          expect(purityDigest.report.structuredBody.risksOrDecisions?.join('\n')).not.toContain('Alert failed');
        }

        // Migration 169 idempotency on mixed cron_exec noise vs legal rows
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO users (id) VALUES ('user-mig169');
          INSERT INTO work_reports (
            id, user_id, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, dedup_key,
            reported_at, created_at, updated_at
          ) VALUES
            ('wr_noise_1', 'user-mig169', 'cron_job', 'incident_alert', 'failed', 'Noise 1', '', '{}', '[]', '[]', 'cron_exec:e1', ${now}, ${now}, ${now}),
            ('wr_noise_2', 'user-mig169', 'cron_job', 'cron_report', 'success', 'Noise 2', '', '{}', '[]', '[]', 'cron_exec:e2', ${now}, ${now}, ${now}),
            ('wr_keep_dash_prefix', 'user-mig169', 'cron_job', 'cron_report', 'success', 'Dash Prefix', '', '{}', '[]', '[]', 'cron-exec:manual', ${now}, ${now}, ${now}),
            ('wr_keep_x_prefix', 'user-mig169', 'cron_job', 'cron_report', 'success', 'X Prefix', '', '{}', '[]', '[]', 'cronXexec:foo', ${now}, ${now}, ${now}),
            ('wr_keep_ai_cron', 'user-mig169', 'cron_job', 'cron_report', 'success', 'AI Business Cron', '', '{}', '[]', '[]', 'custom:ai-cron-1', ${now}, ${now}, ${now}),
            ('wr_keep_ai_cron_null', 'user-mig169', 'cron_job', 'cron_report', 'success', 'AI Cron No Dedup', '', '{}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr_keep_mcp', 'user-mig169', 'mcp', 'task_result', 'success', 'MCP Report', '', '{}', '[]', '[]', 'cron_exec:not-cron-source', ${now}, ${now}, ${now}),
            ('wr_keep_pair', 'user-mig169', 'task_pair', 'task_result', 'success', 'Pair Report', '', '{}', '[]', '[]', 'task_pair:s:t:done', ${now}, ${now}, ${now}),
            ('wr_keep_webhook', 'user-mig169', 'webhook', 'incident_alert', 'failed', 'Webhook Alert', '', '{}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr_keep_digest', 'user-mig169', 'digest', 'digest', 'success', 'Daily Digest', '', '{}', '[]', '[]', 'digest:daily:1', ${now}, ${now}, ${now});
        `]);
        // Execute migration 169 twice to verify idempotency
        psqlExec('test_work_reports', ['-f', MIGRATION_169_PATH]);
        psqlExec('test_work_reports', ['-f', MIGRATION_169_PATH]);
        const keptIds = psqlExec('test_work_reports', ['-c', `
          SELECT id FROM work_reports WHERE user_id = 'user-mig169' ORDER BY id;
        `]).trim().split('\n').filter(Boolean);
        expect(keptIds).toEqual([
          'wr_keep_ai_cron',
          'wr_keep_ai_cron_null',
          'wr_keep_dash_prefix',
          'wr_keep_digest',
          'wr_keep_mcp',
          'wr_keep_pair',
          'wr_keep_webhook',
          'wr_keep_x_prefix',
        ]);

        // Migration 173 deletes only historical literal `task_pair:` task_pair rows,
        // is idempotent, and preserves mcp (including decision_request & work_plan),
        // cron business, webhook, digest, underscore-wildcard traps, and NULL dedup_key rows.
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO users (id) VALUES ('user-mig173');
          INSERT INTO servers (id, user_id, name) VALUES ('srv-mig173', 'user-mig173', 'Mig173Box');
          INSERT INTO work_reports (
            id, user_id, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, dedup_key,
            reported_at, created_at, updated_at
          ) VALUES
            ('wr173_tp_done', 'user-mig173', 'task_pair', 'task_result', 'success', 'Pair Done', '', '{}', '[]', '[]', 'task_pair:srv-mig173:tsk_1:done', ${now}, ${now}, ${now}),
            ('wr173_tp_attention', 'user-mig173', 'task_pair', 'decision_request', 'blocked', '[Attention] Pair Brain Wait', '', '{}', '[]', '[]', 'task_pair:srv-mig173:tsk_1:attention:r2', ${now}, ${now}, ${now}),
            ('wr173_keep_tp_dash_prefix', 'user-mig173', 'task_pair', 'task_result', 'success', 'Dash Prefix', '', '{}', '[]', '[]', 'task-pair:manual', ${now}, ${now}, ${now}),
            ('wr173_keep_tp_x_prefix', 'user-mig173', 'task_pair', 'task_result', 'success', 'X Prefix', '', '{}', '[]', '[]', 'taskXpair:foo', ${now}, ${now}, ${now}),
            ('wr173_keep_tp_null', 'user-mig173', 'task_pair', 'task_result', 'success', 'Null Dedup', '', '{}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr173_keep_mcp_decision', 'user-mig173', 'mcp', 'decision_request', 'blocked', 'Owner Decision', '', '{}', '[]', '[]', 'task_pair:not-task-pair-source', ${now}, ${now}, ${now}),
            ('wr173_keep_mcp_plan', 'user-mig173', 'mcp', 'task_result', 'success', 'Work Plan Done', '', '{}', '[]', '[]', 'work_plan:wp_1:done', ${now}, ${now}, ${now}),
            ('wr173_keep_cron_biz', 'user-mig173', 'cron_job', 'cron_report', 'success', 'Business Digest Cron', '', '{}', '[]', '[]', 'custom:biz-1', ${now}, ${now}, ${now}),
            ('wr173_keep_webhook', 'user-mig173', 'webhook', 'incident_alert', 'failed', 'Webhook Alert', '', '{}', '[]', '[]', NULL, ${now}, ${now}, ${now}),
            ('wr173_keep_digest', 'user-mig173', 'digest', 'digest', 'success', 'Daily Digest', '', '{}', '[]', '[]', 'digest:daily:2', ${now}, ${now}, ${now});
        `]);
        psqlExec('test_work_reports', ['-f', MIGRATION_173_PATH]);
        psqlExec('test_work_reports', ['-f', MIGRATION_173_PATH]);
        const kept173Ids = psqlExec('test_work_reports', ['-c', `
          SELECT id FROM work_reports WHERE user_id = 'user-mig173' ORDER BY id;
        `]).trim().split('\n').filter(Boolean);
        expect(kept173Ids).toEqual([
          'wr173_keep_cron_biz',
          'wr173_keep_digest',
          'wr173_keep_mcp_decision',
          'wr173_keep_mcp_plan',
          'wr173_keep_tp_dash_prefix',
          'wr173_keep_tp_null',
          'wr173_keep_tp_x_prefix',
          'wr173_keep_webhook',
        ]);
        const mig173List = await listWorkReports(db, { userId: 'user-mig173' });
        expect(mig173List.counts.needsDecision).toBe(1);

        // Archiving a decision_request or blocked report excludes it from BOTH
        // `counts.needsDecision` and `needsDecisionOnly` filter (no zombie pending badge).
        await updateWorkReport(db, {
          userId: 'user-mig173',
          id: 'wr173_keep_mcp_decision',
          patch: { reviewStatus: 'archived' },
        });
        const mig173AfterArchive = await listWorkReports(db, { userId: 'user-mig173' });
        expect(mig173AfterArchive.counts.needsDecision).toBe(0);
        const mig173FilteredAfterArchive = await listWorkReports(db, { userId: 'user-mig173', needsDecisionOnly: true });
        expect(mig173FilteredAfterArchive.total).toBe(0);
        expect(mig173FilteredAfterArchive.counts.needsDecision).toBe(0);

        // Resolving an offline decision_request via same dedupKey MUST pass
        // category='task_result' AND outcome='success' to clear needsDecision;
        // omitting category preserves existing 'decision_request' and leaves it pending.
        psqlExec('test_work_reports', ['-c', `INSERT INTO users (id) VALUES ('user-resolve-dedup');`]);
        const openD1 = await createOrUpsertWorkReport(db, {
          userId: 'user-resolve-dedup',
          input: {
            dedupKey: 'offline:d1',
            sourceKind: 'mcp',
            category: 'decision_request',
            outcome: 'blocked',
            title: 'Offline decision 1',
          },
        });
        const openD2 = await createOrUpsertWorkReport(db, {
          userId: 'user-resolve-dedup',
          input: {
            dedupKey: 'offline:d2',
            sourceKind: 'mcp',
            category: 'decision_request',
            outcome: 'blocked',
            title: 'Offline decision 2',
          },
        });
        expect(openD1.status).toBe('ok');
        expect(openD2.status).toBe('ok');
        if (openD1.status !== 'ok' || openD2.status !== 'ok') throw new Error('expected ok');
        const beforeResolve = await listWorkReports(db, { userId: 'user-resolve-dedup', needsDecisionOnly: true });
        expect(beforeResolve.counts.needsDecision).toBe(2);

        // Counterexample: updating only outcome='success' keeps category='decision_request' in pending queue.
        const outcomeOnly = await createOrUpsertWorkReport(db, {
          userId: 'user-resolve-dedup',
          input: {
            dedupKey: 'offline:d1',
            sourceKind: 'mcp',
            outcome: 'success',
            title: 'Offline decision 1 (outcome only)',
          },
        });
        expect(outcomeOnly.status).toBe('ok');
        if (outcomeOnly.status !== 'ok') throw new Error('expected ok');
        expect(outcomeOnly.report.id).toBe(openD1.report.id);
        expect(outcomeOnly.report.category).toBe('decision_request');
        const afterOutcomeOnly = await listWorkReports(db, { userId: 'user-resolve-dedup', needsDecisionOnly: true });
        expect(afterOutcomeOnly.counts.needsDecision).toBe(2);

        // Corrected contract: passing category='task_result' + outcome='success' updates the same row ID
        // and clears d1 from both count and filter while keeping unresolved d2.
        const resolvedD1 = await createOrUpsertWorkReport(db, {
          userId: 'user-resolve-dedup',
          input: {
            dedupKey: 'offline:d1',
            sourceKind: 'mcp',
            category: 'task_result',
            outcome: 'success',
            title: 'Offline decision 1 resolved',
          },
        });
        expect(resolvedD1.status).toBe('ok');
        if (resolvedD1.status !== 'ok') throw new Error('expected ok');
        expect(resolvedD1.report.id).toBe(openD1.report.id);
        expect(resolvedD1.created).toBe(false);
        expect(resolvedD1.updated).toBe(true);
        const afterResolveD1 = await listWorkReports(db, { userId: 'user-resolve-dedup', needsDecisionOnly: true });
        expect(afterResolveD1.counts.needsDecision).toBe(1);
        expect(afterResolveD1.items.map((r) => r.id)).toEqual([openD2.report.id]);

        // Resolve d2 as well -> both count and filter drop to 0.
        const resolvedD2 = await createOrUpsertWorkReport(db, {
          userId: 'user-resolve-dedup',
          input: {
            dedupKey: 'offline:d2',
            sourceKind: 'mcp',
            category: 'task_result',
            outcome: 'success',
            title: 'Offline decision 2 resolved',
          },
        });
        expect(resolvedD2.status).toBe('ok');
        if (resolvedD2.status !== 'ok') throw new Error('expected ok');
        expect(resolvedD2.report.id).toBe(openD2.report.id);
        const afterResolveAll = await listWorkReports(db, { userId: 'user-resolve-dedup', needsDecisionOnly: true });
        expect(afterResolveAll.counts.needsDecision).toBe(0);
        expect(afterResolveAll.total).toBe(0);

        // Real Global Task Mode persistence keeps working while emitting 0 work_reports rows
        psqlExec('test_work_reports', ['-c', `
          ALTER TABLE servers
            ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'online',
            ADD COLUMN IF NOT EXISTS node_role TEXT,
            ADD COLUMN IF NOT EXISTS revoked_at BIGINT;
          INSERT INTO users (id) VALUES ('user-gt-noingest');
          INSERT INTO servers (id, user_id, name, status) VALUES ('srv-gt-noingest', 'user-gt-noingest', 'GlobalTaskBox', 'online');
        `]);
        for (const transition of [
          { status: 'working', round: 1, needsAttention: false, isTerminal: false },
          { status: 'awaiting_brain_decision', round: 1, needsAttention: true, isTerminal: false },
          { status: 'blocked', round: 2, needsAttention: true, isTerminal: false },
          { status: 'done', round: 2, needsAttention: false, isTerminal: true, endedAt: now + 5000 },
        ]) {
          await upsertGlobalTaskSummary(db, {
            serverId: 'srv-gt-noingest',
            taskId: 'tsk_noingest_1',
            projectName: 'prod-app',
            brainSession: 'deck_prod_app_brain',
            brainLabel: 'Prod Brain',
            title: 'Ship v2 billing',
            status: transition.status,
            flags: transition.needsAttention ? ['needs_input'] : [],
            round: transition.round,
            checklist: { total: 2, implemented: 2, audited: 2 },
            isTerminal: transition.isTerminal,
            needsAttention: transition.needsAttention,
            endedAt: transition.endedAt,
            updatedAt: now + transition.round * 1000,
          });
        }
        const persistedTask = await getGlobalTaskSummaryForServerTask(db, 'srv-gt-noingest', 'tsk_noingest_1');
        expect(persistedTask?.status).toBe('done');
        expect(persistedTask?.isTerminal).toBe(true);
        const gtWorkReports = await listWorkReports(db, { userId: 'user-gt-noingest' });
        expect(gtWorkReports.total).toBe(0);
        expect(gtWorkReports.counts.needsDecision).toBe(0);

        // Digest grouping preserves distinct session_label values when project_name is empty
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO users (id) VALUES ('user-digest-origin');
          INSERT INTO work_reports (
            id, user_id, project_name, session_label, source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json, reported_at, created_at, updated_at
          ) VALUES
            ('wr_do_1', 'user-digest-origin', NULL, '甲', 'mcp', 'task_result', 'success', 'Task A', '', '{}', '[]', '[]', ${now}, ${now}, ${now}),
            ('wr_do_2', 'user-digest-origin', NULL, '乙', 'mcp', 'task_result', 'success', 'Task B', '', '{}', '[]', '[]', ${now}, ${now}, ${now});
        `]);
        const originDigest = await generateWorkReportDigest(db, {
          userId: 'user-digest-origin',
          input: { period: 'custom', fromTs: now - 10_000, toTs: now + 10_000 },
        });
        expect(originDigest.status).toBe('ok');
        if (originDigest.status === 'ok') {
          expect(originDigest.report.structuredBody.metrics).toEqual(expect.arrayContaining([
            { label: 'Projects', value: '2', tone: 'neutral' },
          ]));
          expect(originDigest.report.structuredBody.highlights).toEqual(expect.arrayContaining([
            '甲: 1 reports (1 done)',
            '乙: 1 reports (1 done)',
          ]));
        }

        // Cross-server same-name tuple isolation on real PostgreSQL (no Cartesian read of srv-1/Y or srv-2/X)
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO sessions (server_id, name, project_name, project_dir, label) VALUES
            ('srv-1', 'deck_shared_x_brain', 'x', '/x1', 'S1-X'),
            ('srv-1', 'deck_shared_y_brain', 'y', '/y1', 'S1-Y-DECOY'),
            ('srv-2', 'deck_shared_x_brain', 'x', '/x2', 'S2-X-DECOY'),
            ('srv-2', 'deck_shared_y_brain', 'y', '/y2', 'S2-Y');
          INSERT INTO sub_sessions (id, server_id, type, cwd, label, parent_session) VALUES
            ('sub_same', 'srv-1', 'codex', '/s1', 'S1-SUB', 'deck_shared_x_brain'),
            ('sub_same', 'srv-2', 'claude-code', '/s2', NULL, 'deck_shared_y_brain');
        `]);
        const { resolveSessionOriginsBatch } = await import('../src/work-reports/session-origin.js');
        const executedBatchSql: string[] = [];
        const spyDb = {
          query: async <T>(sql: string, params?: unknown[]) => {
            executedBatchSql.push(sql);
            return db!.query<T>(sql, params);
          },
        } as typeof db;
        const crossResolved = await resolveSessionOriginsBatch(spyDb, [
          { serverId: 'srv-1', serverName: null, sessionName: 'deck_shared_x_brain', sessionLabel: null, projectName: null, projectDir: null },
          { serverId: 'srv-2', serverName: null, sessionName: 'deck_shared_y_brain', sessionLabel: null, projectName: null, projectDir: null },
          { serverId: 'srv-2', serverName: null, sessionName: 'deck_sub_sub_same', sessionLabel: null, projectName: null, projectDir: null },
        ]);
        expect(executedBatchSql.filter((s) => s.includes('FROM sessions'))).toHaveLength(1);
        expect(crossResolved).toEqual([
          { serverName: 'AlphaBox', sessionLabel: 'S1-X', projectName: 'x', projectDir: '/x1' },
          { serverName: 'BetaBox', sessionLabel: 'S2-Y', projectName: 'y', projectDir: '/y2' },
          { serverName: 'BetaBox', sessionLabel: 'S2-Y · claude-code', projectName: 'y', projectDir: '/y2' },
        ]);

        // Rebind & unbind upsert on real PostgreSQL must never keep stale server/session metadata
        const boundReport = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'rebind:wr-1',
            serverId: 'srv-1',
            sessionName: 'deck_shared_x_brain',
            title: 'Bound report',
          },
        });
        expect(boundReport.status).toBe('ok');
        if (boundReport.status === 'ok') {
          expect(boundReport.report.serverName).toBe('AlphaBox');
          expect(boundReport.report.sessionLabel).toBe('S1-X');
        }
        const reboundReport = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'rebind:wr-1',
            serverId: 'srv-2',
            sessionName: 'deck_shared_y_brain',
            title: 'Rebound report',
          },
        });
        expect(reboundReport.status).toBe('ok');
        if (reboundReport.status === 'ok') {
          expect(reboundReport.report.serverName).toBe('BetaBox');
          expect(reboundReport.report.sessionLabel).toBe('S2-Y');
          expect(reboundReport.report.projectDir).toBe('/y2');
        }
        const unboundSession = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'rebind:wr-1',
            sessionName: null,
            sessionLabel: '旧会话',
            title: 'Unbound session report',
          },
        });
        expect(unboundSession.status).toBe('ok');
        if (unboundSession.status === 'ok') {
          expect(unboundSession.report.serverName).toBe('BetaBox');
          expect(unboundSession.report.sessionName).toBeNull();
          expect(unboundSession.report.sessionLabel).toBeNull();
        }
        // Legacy row in DB with session_name=NULL and stale session_label still hydrates as NULL
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO work_reports (
            id, user_id, server_id, server_name, session_name, session_label, project_name,
            source_kind, category, outcome, title, summary, structured_body_json, deliverable_ids_json,
            tags_json, reported_at, created_at, updated_at
          ) VALUES (
            'wr_legacy_null_sess', 'user-a', 'srv-1', 'AlphaBox', NULL, '旧会话', 'alpha',
            'mcp', 'task_result', 'success', 'Legacy null session', '', '{}', '[]', '[]', ${now}, ${now}, ${now}
          );
        `]);
        const legacyNull = await getWorkReport(db, { id: 'wr_legacy_null_sess', userId: 'user-a' });
        expect(legacyNull?.sessionName).toBeNull();
        expect(legacyNull?.sessionLabel).toBeNull();
        const unboundServer = await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'rebind:wr-1',
            serverId: null,
            title: 'Unbound server report',
          },
        });
        expect(unboundServer.status).toBe('ok');
        if (unboundServer.status === 'ok') {
          expect(unboundServer.report.serverId).toBeNull();
          expect(unboundServer.report.serverName).toBeNull();
          expect(unboundServer.report.sessionLabel).toBeNull();
        }

        // Concurrent first-time unkeyed and volatile-keyed submissions must serialize via
        // pg_advisory_xact_lock, creating exactly 1 row with the same ID.
        const [raceUnkeyed, raceVolatile] = await Promise.all([
          createOrUpsertWorkReport(db, {
            userId: 'user-a',
            input: {
              serverId: 'srv-1',
              sessionName: 'deck_race_brain',
              sourceKind: 'cron_job',
              category: 'incident_alert',
              outcome: 'blocked',
              title: '并发首报带宽跌落',
              summary: 'unkeyed first report',
              reportedAt: now,
            },
          }),
          createOrUpsertWorkReport(db, {
            userId: 'user-a',
            input: {
              serverId: 'srv-1',
              sessionName: 'deck_race_brain',
              sourceKind: 'cron_job',
              category: 'incident_alert',
              outcome: 'blocked',
              title: '并发首报带宽跌落',
              summary: 'volatile first report',
              dedupKey: 'gz-bw-execution-aaa111111111',
              reportedAt: now + 1,
            },
          }),
        ]);
        expect(raceUnkeyed.status).toBe('ok');
        expect(raceVolatile.status).toBe('ok');
        if (raceUnkeyed.status === 'ok' && raceVolatile.status === 'ok') {
          expect(raceUnkeyed.report.id).toBe(raceVolatile.report.id);
          expect(Number(raceUnkeyed.created) + Number(raceVolatile.created)).toBe(1);
        }
        const raceRows = await db.query<{ id: string }>(
          `SELECT id FROM work_reports WHERE user_id = 'user-a' AND server_id = 'srv-1' AND session_name = 'deck_race_brain'`,
        );
        expect(raceRows).toHaveLength(1);

        // Server filter aggregation (byServer), renamed/blank-name/deleted fallback, restrictServerId, export, batch-read & digest
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO users (id) VALUES ('user-srv-filter'), ('user-srv-other');
          INSERT INTO servers (id, user_id, name) VALUES
            ('srv-sf-renamed', 'user-srv-filter', 'Renamed Server'),
            ('srv-sf-b', 'user-srv-filter', 'Server B'),
            ('srv-sf-snap', 'user-srv-filter', '   '),
            ('srv-sf-blank', 'user-srv-filter', ''),
            ('srv-sf-to-delete', 'user-srv-filter', 'Retired Server'),
            ('srv-sf-live-dup', 'user-srv-filter', 'Retired Server'),
            ('srv-sf-other', 'user-srv-other', 'Other User Server');
          INSERT INTO work_reports (
            id, user_id, server_id, server_name, project_name,
            source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json,
            review_status, reported_at, created_at, updated_at
          ) VALUES
            ('wr_sf_1', 'user-srv-filter', 'srv-sf-renamed', 'Old Name', 'proj-a', 'mcp', 'task_result', 'success', 'R1', '', '{}', '[]', '[]', 'unread', ${now}, ${now}, ${now}),
            ('wr_sf_2', 'user-srv-filter', 'srv-sf-renamed', 'Old Name 2', 'proj-b', 'mcp', 'task_result', 'success', 'R2', '', '{}', '[]', '[]', 'unread', ${now - 1000}, ${now}, ${now}),
            ('wr_sf_3', 'user-srv-filter', 'srv-sf-b', 'Server B', 'proj-a', 'mcp', 'task_result', 'success', 'R3', '', '{}', '[]', '[]', 'unread', ${now - 2000}, ${now}, ${now}),
            ('wr_sf_4', 'user-srv-filter', 'srv-sf-snap', 'Snapshot Box', 'proj-c', 'mcp', 'task_result', 'success', 'R4', '', '{}', '[]', '[]', 'unread', ${now - 3000}, ${now}, ${now}),
            ('wr_sf_5', 'user-srv-filter', 'srv-sf-blank', '', 'proj-d', 'mcp', 'task_result', 'success', 'R5', '', '{}', '[]', '[]', 'unread', ${now - 4000}, ${now}, ${now}),
            ('wr_sf_del', 'user-srv-filter', 'srv-sf-to-delete', 'Retired Server', 'proj-r', 'mcp', 'task_result', 'success', 'RD', '', '{}', '[]', '[]', 'unread', ${now - 4500}, ${now}, ${now}),
            ('wr_sf_dup', 'user-srv-filter', 'srv-sf-live-dup', 'Retired Server', 'proj-r', 'mcp', 'task_result', 'success', 'RL', '', '{}', '[]', '[]', 'unread', ${now - 4600}, ${now}, ${now}),
            ('wr_sf_null', 'user-srv-filter', NULL, NULL, 'proj-e', 'mcp', 'task_result', 'success', 'RN', '', '{}', '[]', '[]', 'unread', ${now - 5000}, ${now}, ${now}),
            ('wr_sf_other', 'user-srv-other', 'srv-sf-other', 'Other User Server', 'proj-x', 'mcp', 'task_result', 'success', 'RO', '', '{}', '[]', '[]', 'unread', ${now}, ${now}, ${now});
          DELETE FROM servers WHERE id = 'srv-sf-to-delete';
        `]);

        const historicalRetiredKey = makeHistoricalServerFilterKey('Retired Server');
        const sfAll = await listWorkReports(db, { userId: 'user-srv-filter' });
        expect(sfAll.counts.byServer).toEqual([
          { serverId: 'srv-sf-renamed', serverName: 'Renamed Server', count: 2 },
          { serverId: 'srv-sf-live-dup', serverName: 'Retired Server', count: 1 },
          { serverId: historicalRetiredKey, serverName: 'Retired Server', count: 1 },
          { serverId: 'srv-sf-b', serverName: 'Server B', count: 1 },
          { serverId: 'srv-sf-snap', serverName: 'Snapshot Box', count: 1 },
          { serverId: 'srv-sf-blank', serverName: 'srv-sf-blank', count: 1 },
        ]);

        // Historical key isolates deleted server from a live server sharing the same display name.
        const sfHistorical = await listWorkReports(db, { userId: 'user-srv-filter', serverId: historicalRetiredKey });
        expect(sfHistorical.items.map((it) => it.id)).toEqual(['wr_sf_del']);
        const sfLiveDup = await listWorkReports(db, { userId: 'user-srv-filter', serverId: 'srv-sf-live-dup' });
        expect(sfLiveDup.items.map((it) => it.id)).toEqual(['wr_sf_dup']);

        const sfHistoricalRestricted = await listWorkReports(db, {
          userId: 'user-srv-filter',
          serverId: historicalRetiredKey,
          restrictServerId: 'srv-sf-renamed',
        });
        expect(sfHistoricalRestricted.items.every((it) => it.serverId === 'srv-sf-renamed')).toBe(true);
        expect(sfHistoricalRestricted.counts.byServer).toEqual([
          { serverId: 'srv-sf-renamed', serverName: 'Renamed Server', count: 2 },
        ]);

        const sfHistoricalExport = await listWorkReportsForExport(db, {
          userId: 'user-srv-filter',
          filter: { serverId: historicalRetiredKey },
        });
        expect(sfHistoricalExport.map((r) => r.id)).toEqual(['wr_sf_del']);

        const sfHistoricalBatch = await batchMarkWorkReportsRead(db, {
          userId: 'user-srv-filter',
          input: { filter: { serverId: historicalRetiredKey } },
        });
        expect(sfHistoricalBatch.updatedCount).toBe(1);
        expect((await getWorkReport(db, { id: 'wr_sf_del', userId: 'user-srv-filter' }))?.reviewStatus).toBe('read');
        expect((await getWorkReport(db, { id: 'wr_sf_dup', userId: 'user-srv-filter' }))?.reviewStatus).toBe('unread');

        const sfHistDigest = await generateWorkReportDigest(db, {
          userId: 'user-srv-filter',
          input: { period: 'daily', serverId: historicalRetiredKey },
          nowMs: now,
        });
        const sfLiveDupDigest = await generateWorkReportDigest(db, {
          userId: 'user-srv-filter',
          input: { period: 'daily', serverId: 'srv-sf-live-dup' },
          nowMs: now,
        });
        expect(sfHistDigest.status).toBe('ok');
        expect(sfLiveDupDigest.status).toBe('ok');
        if (sfHistDigest.status === 'ok' && sfLiveDupDigest.status === 'ok') {
          expect(sfHistDigest.sourceCount).toBe(1);
          expect(sfHistDigest.report.serverId).toBeNull();
          expect(sfHistDigest.report.serverName).toBe('Retired Server');
          expect(sfLiveDupDigest.sourceCount).toBe(1);
          expect(sfLiveDupDigest.report.serverId).toBe('srv-sf-live-dup');
          expect(sfHistDigest.report.id).not.toBe(sfLiveDupDigest.report.id);
        }

        const sfFiltered = await listWorkReports(db, { userId: 'user-srv-filter', serverId: 'srv-sf-renamed' });
        expect(sfFiltered.total).toBe(2);
        expect(sfFiltered.items.every((it) => it.serverId === 'srv-sf-renamed')).toBe(true);
        // Dropdown counts stay scoped to visibility rather than collapsing to the selected server.
        expect(sfFiltered.counts.byServer).toHaveLength(6);

        // restrictServerId cannot be bypassed by passing another serverId.
        const sfRestricted = await listWorkReports(db, {
          userId: 'user-srv-filter',
          serverId: 'srv-sf-b',
          restrictServerId: 'srv-sf-renamed',
        });
        expect(sfRestricted.total).toBe(2);
        expect(sfRestricted.items.every((it) => it.serverId === 'srv-sf-renamed')).toBe(true);
        expect(sfRestricted.counts.byServer).toEqual([
          { serverId: 'srv-sf-renamed', serverName: 'Renamed Server', count: 2 },
        ]);

        // Export intersects reportIds with filter so a report moved to another server after ID selection is excluded.
        const sfExported = await listWorkReportsForExport(db, {
          userId: 'user-srv-filter',
          reportIds: ['wr_sf_1', 'wr_sf_3'],
          filter: { serverId: 'srv-sf-b', projectName: 'proj-a' },
        });
        expect(sfExported.map((r) => r.id)).toEqual(['wr_sf_3']);

        // Export with doneOnly=true excludes a report that turned blocked on the SAME server/project/category after ID selection.
        psqlExec('test_work_reports', ['-c', `
          INSERT INTO work_reports (
            id, user_id, server_id, server_name, project_name,
            source_kind, category, outcome, title, summary,
            structured_body_json, deliverable_ids_json, tags_json,
            review_status, reported_at, created_at, updated_at
          ) VALUES
            ('wr_sf_3_blocked', 'user-srv-filter', 'srv-sf-b', 'Server B', 'proj-a', 'mcp', 'task_result', 'blocked', 'R3B', '', '{}', '[]', '[]', 'read', ${now - 2100}, ${now}, ${now});
        `]);
        const sfDoneExported = await listWorkReportsForExport(db, {
          userId: 'user-srv-filter',
          reportIds: ['wr_sf_3', 'wr_sf_3_blocked'],
          filter: { serverId: 'srv-sf-b', projectName: 'proj-a', category: 'task_result', doneOnly: true },
        });
        expect(sfDoneExported.map((r) => r.id)).toEqual(['wr_sf_3']);

        // Normal deleteServer() preserves historical fallback labels even when snapshot server_name (and servers.name) are blank.
        psqlExec('test_work_reports', ['-c', `
          ALTER TABLE servers ADD COLUMN IF NOT EXISTS host_server_id TEXT;
          CREATE TABLE IF NOT EXISTS server_token_usage_facts (server_id TEXT);
          CREATE TABLE IF NOT EXISTS cron_jobs (server_id TEXT);
          CREATE TABLE IF NOT EXISTS channel_bindings (server_id TEXT);
          CREATE TABLE IF NOT EXISTS controlled_node_enrollments_v2 (
            used_at BIGINT,
            redeemed_server_id TEXT,
            install_id TEXT,
            node_token_hash TEXT,
            revoked_at BIGINT
          );
        `]);
        expect(await deleteServer(db, 'srv-sf-snap', 'user-srv-filter')).toBe(true);
        expect(await deleteServer(db, 'srv-sf-blank', 'user-srv-filter')).toBe(true);
        const snapAfterDelete = await getWorkReport(db, { id: 'wr_sf_4', userId: 'user-srv-filter' });
        const blankAfterDelete = await getWorkReport(db, { id: 'wr_sf_5', userId: 'user-srv-filter' });
        expect(snapAfterDelete?.serverId).toBeNull();
        expect(snapAfterDelete?.serverName).toBe('Snapshot Box');
        expect(blankAfterDelete?.serverId).toBeNull();
        expect(blankAfterDelete?.serverName).toBe('srv-sf-blank');
        const blankHistKey = makeHistoricalServerFilterKey('srv-sf-blank');
        const snapHistKey = makeHistoricalServerFilterKey('Snapshot Box');
        const sfAfterDeletes = await listWorkReports(db, { userId: 'user-srv-filter' });
        expect(sfAfterDeletes.counts.byServer).toEqual(expect.arrayContaining([
          { serverId: snapHistKey, serverName: 'Snapshot Box', count: 1 },
          { serverId: blankHistKey, serverName: 'srv-sf-blank', count: 1 },
        ]));
        expect((await listWorkReports(db, { userId: 'user-srv-filter', serverId: blankHistKey })).items.map((it) => it.id)).toEqual(['wr_sf_5']);

        // Restricted batchMarkWorkReportsRead cannot touch another server.
        const restrictedBatch = await batchMarkWorkReportsRead(db, {
          userId: 'user-srv-filter',
          input: { filter: { serverId: 'srv-sf-b' } },
          restrictServerId: 'srv-sf-renamed',
        });
        expect(restrictedBatch.updatedCount).toBe(2);
        const sfBStillUnread = await getWorkReport(db, { id: 'wr_sf_3', userId: 'user-srv-filter' });
        expect(sfBStillUnread?.reviewStatus).toBe('unread');

        const sfBatchRead = await batchMarkWorkReportsRead(db, {
          userId: 'user-srv-filter',
          input: { filter: { serverId: 'srv-sf-b' } },
        });
        expect(sfBatchRead.updatedCount).toBe(1);
        const sfBRead = await getWorkReport(db, { id: 'wr_sf_3', userId: 'user-srv-filter' });
        expect(sfBRead?.reviewStatus).toBe('read');

        // Per-server digests filter source reports and do not collide on dedupKey.
        const sfDigest1 = await generateWorkReportDigest(db, {
          userId: 'user-srv-filter',
          input: { period: 'daily', serverId: 'srv-sf-renamed' },
          nowMs: now,
        });
        const sfDigest2 = await generateWorkReportDigest(db, {
          userId: 'user-srv-filter',
          input: { period: 'daily', serverId: 'srv-sf-b' },
          nowMs: now,
        });
        expect(sfDigest1.status).toBe('ok');
        expect(sfDigest2.status).toBe('ok');
        if (sfDigest1.status === 'ok' && sfDigest2.status === 'ok') {
          expect(sfDigest1.sourceCount).toBe(2);
          expect(sfDigest1.report.serverId).toBe('srv-sf-renamed');
          expect(sfDigest2.sourceCount).toBe(2);
          expect(sfDigest2.report.serverId).toBe('srv-sf-b');
          expect(sfDigest1.report.id).not.toBe(sfDigest2.report.id);
        }
      } finally {
        await db?.close().catch(() => {});
        try {
          execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe', env: pgEnv });
        } catch {
          // ignore stop failure on cleanup
        }
      }
    },
    60_000,
  );
});
