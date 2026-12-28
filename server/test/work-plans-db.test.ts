import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/client.js';
import { createOrUpsertWorkReport } from '../src/db/work-reports.js';
import {
  createOrUpsertWorkPlan,
  deleteWorkPlan,
  getWorkPlan,
  getWorkPlanAccessResult,
  listWorkPlans,
  markWorkPlanExecuted,
  updateWorkPlan,
} from '../src/db/work-plans.js';
import { WORK_PLAN_SUBJECT_KIND } from '../../shared/work-plans.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_161 = resolve(__dirname, '../src/db/migrations/161_deliverables.sql');
const MIGRATION_167 = resolve(__dirname, '../src/db/migrations/167_work_reports.sql');
const MIGRATION_168 = resolve(__dirname, '../src/db/migrations/168_work_plans.sql');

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

describe('work_plans DB & migration 168 on real PostgreSQL', () => {
  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'applies 168_work_plans.sql idempotently, recovers invalid index, isolates cross-owner feedback & deliverables, redacts viewer user_note, and enforces stepPatch + dedup',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-work-plans-pg-'));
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

      const dbUrl = `postgres://postgres@localhost/test_work_plans?host=${encodeURIComponent(pgSockDir)}`;
      let db: ReturnType<typeof createDatabase> | null = null;
      try {
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_work_plans;']);
        psqlExec('test_work_plans', ['-c', `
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
          INSERT INTO users (id) VALUES ('user-a'), ('user-b');
          INSERT INTO servers (id, user_id, name) VALUES
            ('srv-1', 'user-a', 'AlphaBox'),
            ('srv-2', 'user-a', 'BetaBox');
          CREATE TABLE enterprise_dummy (id TEXT);
        `]);
        psqlExec('test_work_plans', ['-f', MIGRATION_161]);
        psqlExec('test_work_plans', ['-f', MIGRATION_167]);
        // Apply 168 twice to verify idempotency + invalid concurrent index recovery
        psqlExec('test_work_plans', ['-f', MIGRATION_168]);
        psqlExec('test_work_plans', ['-f', MIGRATION_168]);
        expect(readFileSync(MIGRATION_168, 'utf8')).toContain('-- imcodes:no-transaction');
        psqlExec('test_work_plans', ['-c', `
          UPDATE pg_index SET indisvalid = FALSE
           WHERE indexrelid = 'idx_work_plans_user_status'::regclass;
        `]);
        psqlExec('test_work_plans', ['-f', MIGRATION_168]);
        const validAfter = psqlExec('test_work_plans', ['-c', `
          SELECT indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = 'idx_work_plans_user_status';
        `]).trim();
        expect(validAfter).toBe('t');

        psqlExec('test_work_plans', ['-c', `
          INSERT INTO deliverables (id, user_id, title, summary, created_at, updated_at) VALUES
            ('del-a1', 'user-a', 'Plan Spec', '', 1000, 1000),
            ('del-b1', 'user-b', 'Secret B Deliverable', '', 1000, 1000);
        `]);

        db = createDatabase(dbUrl);

        // Cross-tenant deliverable attachment rejected
        const badDel = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: { title: 'Bad plan', deliverableIds: ['del-b1'] },
        });
        expect(badDel.status).toBe('deliverable_forbidden');

        // Create plan for user-a
        const created = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'plan:q4-launch',
            serverId: 'srv-1',
            projectName: 'alpha',
            title: 'Q4 Launch Plan',
            goal: 'Coordinate rollout 100%_safe\\v2',
            cadence: 'one_shot',
            status: 'proposed',
            steps: [
              { id: 's1', title: 'Prep DB_100%', status: 'pending', detail: 'Verify backup' },
              { id: 's2', title: 'Roll out API', status: 'pending' },
            ],
            deliverableIds: ['del-a1'],
            tags: ['q4', '100%_ok'],
            userNote: 'OWNER_SECRET_PLAN_NOTE',
          },
        });
        expect(created.status).toBe('ok');
        if (created.status !== 'ok') return;
        const planId = created.plan.id;

        // Idempotent upsert preserves starred, userNote, and existing steps when omitted
        await updateWorkPlan(db, {
          id: planId,
          userId: 'user-a',
          patch: {
            starred: true,
            stepPatch: { stepId: 's1', status: 'done', note: 'Verified backup OK' },
          },
        });
        const reup = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'plan:q4-launch',
            title: 'Q4 Launch Plan Updated',
          },
        });
        expect(reup.status).toBe('ok');
        if (reup.status === 'ok') {
          expect(reup.created).toBe(false);
          expect(reup.plan.starred).toBe(true);
          expect(reup.plan.userNote).toBe('OWNER_SECRET_PLAN_NOTE');
          expect(reup.plan.steps).toHaveLength(2);
          expect(reup.plan.steps.find((s) => s.id === 's1')).toMatchObject({ status: 'done', note: 'Verified backup OK' });
        }

        // Replaying the original step list without status/note MUST preserve done status and note
        const reupWithSteps = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'plan:q4-launch',
            title: 'Q4 Launch Plan Updated',
            steps: [
              { id: 's1', title: 'Prep DB_100%' },
              { id: 's2', title: 'Roll out API' },
            ],
          },
        });
        expect(reupWithSteps.status).toBe('ok');
        if (reupWithSteps.status === 'ok') {
          expect(reupWithSteps.created).toBe(false);
          expect(reupWithSteps.plan.steps.find((s) => s.id === 's1')).toMatchObject({
            status: 'done',
            detail: 'Verify backup',
            note: 'Verified backup OK',
          });
        }

        // Explicit status='pending' resets step status, explicit note='' clears note, new step defaults pending
        const explicitReset = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: {
            dedupKey: 'plan:q4-launch',
            title: 'Q4 Launch Plan Updated',
            steps: [
              { id: 's1', title: 'Prep DB_100%', status: 'pending', note: '' },
              { id: 's2', title: 'Roll out API' },
              { id: 's3', title: 'Post-launch check' },
            ],
          },
        });
        expect(explicitReset.status).toBe('ok');
        if (explicitReset.status === 'ok') {
          expect(explicitReset.plan.steps.find((s) => s.id === 's1')).toMatchObject({ status: 'pending' });
          expect(explicitReset.plan.steps.find((s) => s.id === 's1')?.note).toBeUndefined();
          expect(explicitReset.plan.steps.find((s) => s.id === 's3')).toMatchObject({ status: 'pending' });
        }

        // Restore original 2-step list with s1 back to pending before mark-executed check
        await updateWorkPlan(db, {
          id: planId,
          userId: 'user-a',
          patch: {
            steps: [
              { id: 's1', title: 'Prep DB_100%', detail: 'Verify backup', status: 'pending' },
              { id: 's2', title: 'Roll out API', status: 'pending' },
            ],
          },
        });

        // mark-executed activates plan and marks s1 in_progress
        const execRes = await markWorkPlanExecuted(db, {
          id: planId,
          userId: 'user-a',
          input: { stepId: 's1', instruction: 'Run canary' },
        });
        expect(execRes.status).toBe('ok');
        if (execRes.status === 'ok') {
          expect(execRes.plan.status).toBe('active');
          expect(execRes.plan.executedAt).not.toBeNull();
          expect(execRes.plan.steps.find((s) => s.id === 's1')?.status).toBe('in_progress');
          expect(execRes.executionPrompt).toContain('Run canary');
        }

        // Linked feedback reports: user-a creates 2 (1 success, 1 blocked);
        // user-b attempts to forge a report pointing to user-a's planId!
        await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            subjectKind: WORK_PLAN_SUBJECT_KIND,
            subjectId: planId,
            title: 'Step 1 blocked on quota',
            outcome: 'blocked',
            category: 'decision_request',
            reportedAt: 1000,
          },
        });
        await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            subjectKind: WORK_PLAN_SUBJECT_KIND,
            subjectId: planId,
            title: 'Step 1 retried OK',
            outcome: 'success',
            category: 'task_result',
            reportedAt: 2000,
          },
        });
        await createOrUpsertWorkReport(db, {
          userId: 'user-b',
          input: {
            subjectKind: WORK_PLAN_SUBJECT_KIND,
            subjectId: planId,
            title: 'FORGED CROSS-OWNER FEEDBACK',
            outcome: 'failed',
            category: 'incident_alert',
            reportedAt: 9999,
          },
        });

        // Malformed legacy row tolerance
        psqlExec('test_work_plans', ['-c', `
          INSERT INTO work_plans (
            id, user_id, title, goal, steps_json, tags_json, deliverable_ids_json, created_at, updated_at
          ) VALUES (
            'wp_corrupt', 'user-a', 'Legacy plan', '', '{bad-json', 'bad-tags', 'bad-dels', 1000, 1000
          );
        `]);

        // Search SQL LIKE wildcards across steps_json & tags_json
        const stepSearch = await listWorkPlans(db, { userId: 'user-a', q: 'DB_100%' });
        expect(stepSearch.total).toBe(1);
        const fb = stepSearch.items[0]!.feedbackSummary;
        expect(fb.reportCount).toBe(2); // FORGED user-b report excluded!
        expect(fb.blockedReportCount).toBe(1);
        expect(fb.latestReportTitle).toBe('Step 1 retried OK');
        expect(fb.latestReportOutcome).toBe('success');

        const detail = await getWorkPlan(db, { id: planId, userId: 'user-a' });
        expect(detail?.feedbackReports).toHaveLength(2);
        expect(detail?.feedbackReports.map((r) => r.title)).not.toContain('FORGED CROSS-OWNER FEEDBACK');

        // Viewer read-only isolation + private note redaction + q-probe blocked
        const extra = [{
          ownerUserId: 'user-a',
          ownerDisplayName: 'Alice',
          groupId: 'grp-eng',
          groupName: 'Engineering',
          role: 'viewer' as const,
        }];
        const viewerList = await listWorkPlans(db, { userId: 'user-b', scope: 'group', groupId: 'grp-eng', extraAccess: extra });
        expect(viewerList.total).toBe(2);
        expect(viewerList.groups).toEqual([{ groupId: 'grp-eng', groupName: 'Engineering', count: 2 }]);
        const viewed = viewerList.items.find((p) => p.id === planId)!;
        expect(viewed.accessRole).toBe('viewer');
        expect(viewed.userNote).toBe('');
        expect(viewed.starred).toBe(false);
        expect(viewed.linkedDeliverables).toHaveLength(1);
        expect(viewed.feedbackSummary.reportCount).toBe(2);

        expect((await listWorkPlans(db, { userId: 'user-b', scope: 'all', q: 'OWNER_SECRET_PLAN_NOTE', extraAccess: extra })).total).toBe(0);
        expect((await updateWorkPlan(db, { id: planId, userId: 'user-b', patch: { status: 'completed' }, extraAccess: extra })).status).toBe('forbidden');
        expect((await markWorkPlanExecuted(db, { id: planId, userId: 'user-b', input: {}, extraAccess: extra })).status).toBe('forbidden');
        expect(await deleteWorkPlan(db, { id: planId, userId: 'user-b', extraAccess: extra })).toBe('forbidden');

        // Delete plan leaves linked reports intact!
        expect(await deleteWorkPlan(db, { id: 'wp_corrupt', userId: 'user-a' })).toBe('deleted');
        expect((await getWorkPlan(db, { id: planId, userId: 'user-a' }))?.feedbackReports).toHaveLength(2);
        // 4x concurrent dedup upsert produces 1 row
        const concurrent = await Promise.all(
          Array.from({ length: 4 }, () =>
            createOrUpsertWorkPlan(db!, { userId: 'user-a', input: { dedupKey: 'concurrent:wp', title: 'Same plan' } }),
          ),
        );
        expect(concurrent.every((r) => r.status === 'ok')).toBe(true);
        expect(psqlExec('test_work_plans', ['-c', `SELECT COUNT(*) FROM work_plans WHERE dedup_key = 'concurrent:wp';`]).trim()).toBe('1');

        // Participant restriction scopes BOTH feedbackSummary and feedbackReports across list/detail/writes
        const scopedPlanRes = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: {
            serverId: 'srv-1',
            sessionName: 'deck_proj_a',
            title: 'Scoped Plan A',
            steps: [{ id: 's1', title: 'Run check' }],
          },
        });
        expect(scopedPlanRes.status).toBe('ok');
        if (scopedPlanRes.status !== 'ok') return;
        const scopedPlanId = scopedPlanRes.plan.id;

        await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            serverId: 'srv-1',
            sessionName: 'deck_proj_a',
            subjectKind: WORK_PLAN_SUBJECT_KIND,
            subjectId: scopedPlanId,
            title: 'IN_SCOPE_FEEDBACK',
            outcome: 'success',
            reportedAt: 1000,
          },
        });
        await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            serverId: 'srv-1',
            sessionName: 'deck_proj_b',
            subjectKind: WORK_PLAN_SUBJECT_KIND,
            subjectId: scopedPlanId,
            title: 'OUT_OF_SCOPE_SESSION_FEEDBACK',
            outcome: 'failed',
            reportedAt: 2000,
          },
        });
        await createOrUpsertWorkReport(db, {
          userId: 'user-a',
          input: {
            serverId: 'srv-2',
            sessionName: 'deck_proj_a',
            subjectKind: WORK_PLAN_SUBJECT_KIND,
            subjectId: scopedPlanId,
            title: 'OUT_OF_SCOPE_SERVER_FEEDBACK',
            outcome: 'blocked',
            reportedAt: 3000,
          },
        });

        // Owner sees all 3 feedback reports
        const ownerDetail = await getWorkPlan(db, { id: scopedPlanId, userId: 'user-a' });
        expect(ownerDetail?.plan.feedbackSummary.reportCount).toBe(3);
        expect(ownerDetail?.feedbackReports).toHaveLength(3);

        // Participant scoped to (srv-1, deck_proj_a) sees ONLY IN_SCOPE_FEEDBACK everywhere
        const pList = await listWorkPlans(db, {
          userId: 'user-a',
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_proj_a',
        });
        expect(pList.items).toHaveLength(1);
        expect(pList.items[0]!.feedbackSummary.reportCount).toBe(1);
        expect(pList.items[0]!.feedbackSummary.latestReportTitle).toBe('IN_SCOPE_FEEDBACK');

        const pDetail = await getWorkPlanAccessResult(db, {
          id: scopedPlanId,
          userId: 'user-a',
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_proj_a',
        });
        expect(pDetail.status).toBe('ok');
        if (pDetail.status === 'ok') {
          expect(pDetail.detail.plan.feedbackSummary.reportCount).toBe(1);
          expect(pDetail.detail.plan.feedbackSummary.latestReportTitle).toBe('IN_SCOPE_FEEDBACK');
          expect(pDetail.detail.feedbackReports.map((r) => r.title)).toEqual(['IN_SCOPE_FEEDBACK']);
        }

        const pWrite = await updateWorkPlan(db, {
          id: scopedPlanId,
          userId: 'user-a',
          patch: { status: 'active' },
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_proj_a',
        });
        expect(pWrite.status).toBe('ok');
        if (pWrite.status === 'ok') {
          expect(pWrite.plan.feedbackSummary.reportCount).toBe(1);
          expect(pWrite.plan.feedbackSummary.latestReportTitle).toBe('IN_SCOPE_FEEDBACK');
        }

        const pUpsert = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: { planId: scopedPlanId, title: 'Scoped Plan A' },
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_proj_a',
        });
        expect(pUpsert.status).toBe('ok');
        if (pUpsert.status === 'ok') {
          expect(pUpsert.plan.feedbackSummary.reportCount).toBe(1);
          expect(pUpsert.plan.feedbackSummary.latestReportTitle).toBe('IN_SCOPE_FEEDBACK');
        }

        // Participant scoped to another session or server gets forbidden before loading feedback
        expect((await getWorkPlanAccessResult(db, {
          id: scopedPlanId,
          userId: 'user-a',
          restrictServerId: 'srv-1',
          restrictSessionName: 'deck_proj_b',
        })).status).toBe('forbidden');
        expect((await getWorkPlanAccessResult(db, {
          id: scopedPlanId,
          userId: 'user-a',
          restrictServerId: 'srv-2',
          restrictSessionName: 'deck_proj_a',
        })).status).toBe('forbidden');

        // Rebind & unbind upsert on real PostgreSQL must never keep stale server/session metadata
        psqlExec('test_work_plans', ['-c', `
          INSERT INTO sessions (server_id, name, project_name, project_dir, label) VALUES
            ('srv-1', 'deck_alpha_brain', 'alpha', '/work/alpha', 'Alpha Main'),
            ('srv-2', 'deck_beta_brain', 'beta', '/work/beta', 'Beta Main');
        `]);
        const planBound = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: { dedupKey: 'rebind:wp-1', serverId: 'srv-1', sessionName: 'deck_alpha_brain', title: 'Plan 1' },
        });
        expect(planBound.status).toBe('ok');
        if (planBound.status === 'ok') {
          expect(planBound.plan.serverName).toBe('AlphaBox');
          expect(planBound.plan.sessionLabel).toBe('Alpha Main');
        }
        const planRebound = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: { dedupKey: 'rebind:wp-1', serverId: 'srv-2', sessionName: 'deck_beta_brain', title: 'Plan 1 Rebound' },
        });
        expect(planRebound.status).toBe('ok');
        if (planRebound.status === 'ok') {
          expect(planRebound.plan.serverName).toBe('BetaBox');
          expect(planRebound.plan.sessionLabel).toBe('Beta Main');
          expect(planRebound.plan.projectDir).toBe('/work/beta');
        }
        const planUnbound = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: { dedupKey: 'rebind:wp-1', sessionName: null, sessionLabel: '旧会话', title: 'Plan 1 Unbound' },
        });
        expect(planUnbound.status).toBe('ok');
        if (planUnbound.status === 'ok') {
          expect(planUnbound.plan.serverName).toBe('BetaBox');
          expect(planUnbound.plan.sessionName).toBeNull();
          expect(planUnbound.plan.sessionLabel).toBeNull();
        }
        const planNoServer = await createOrUpsertWorkPlan(db, {
          userId: 'user-a',
          input: { dedupKey: 'rebind:wp-1', serverId: null, title: 'Plan 1 No Server' },
        });
        expect(planNoServer.status).toBe('ok');
        if (planNoServer.status === 'ok') {
          expect(planNoServer.plan.serverId).toBeNull();
          expect(planNoServer.plan.serverName).toBeNull();
          expect(planNoServer.plan.sessionLabel).toBeNull();
        }
      } finally {
        await db?.close().catch(() => {});
        try {
          execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe', env: pgEnv });
        } catch {
          // ignore
        }
      }
    },
    60_000,
  );
});
