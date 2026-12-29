import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GlobalTaskSummaryRow } from '../../shared/global-task-mode.js';
import type { Database } from '../src/db/client.js';
import {
  __setLoadedEnterpriseServerPluginForTests,
  notifyEnterpriseWorkReportSaved,
  resolveEnterpriseWorkReportExtraAccess,
} from '../src/enterprise-host.js';
import type { CloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import type { WorkReportRecord } from '../../shared/work-reports.js';

const createOrUpsertWorkReportMock = vi.fn();
const listWorkReportsForExportMock = vi.fn();
const insertCloudDocMock = vi.fn();
const getCloudDocFolderByIdMock = vi.fn();

vi.mock('../src/db/work-reports.js', () => ({
  createOrUpsertWorkReport: (...args: unknown[]) => createOrUpsertWorkReportMock(...args),
  listWorkReportsForExport: (...args: unknown[]) => listWorkReportsForExportMock(...args),
  buildWorkReportFilterWhere: () => ({ whereSql: 'wr.user_id = $1', values: ['user-a'], scopeWhereSql: 'wr.user_id = $1', scopeValues: ['user-a'] }),
  withWorkReportReadSnapshot: async (db: Database, fn: (tx: Database) => Promise<unknown>) => fn(db),
}));

vi.mock('../src/db/cloud-docs.js', () => ({
  insertCloudDoc: (...args: unknown[]) => insertCloudDocMock(...args),
  getCloudDocFolderById: (...args: unknown[]) => getCloudDocFolderByIdMock(...args),
  isDefinitelyUncommittedDbError: (err: unknown) => {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    return code === '23505' || code === '42P01';
  },
}));

import {
  classifyCronExecutionForWorkReport,
  maybeAutoIngestCronReport,
  maybeAutoIngestTaskPairReport,
} from '../src/work-reports/auto-ingest.js';
import { exportWorkReportsToCloudDoc, generateWorkReportDigest } from '../src/work-reports/digest.js';
import { CRON_RECEIPT_STATES as SHARED_CRON_RECEIPT_STATES } from '../../shared/cron-types.js';
import {
  CRON_RECEIPT_STATES as REEXPORTED_CRON_RECEIPT_STATES,
  applyCronExecutionResult,
} from '../src/cron/execution-result.js';
import { dispatchJobNow } from '../src/cron/job-dispatch.js';
import type { Env } from '../src/env.js';
import type { DbCronJob } from '../src/db/queries.js';

function makeTaskRow(overrides: Partial<GlobalTaskSummaryRow> = {}): GlobalTaskSummaryRow {
  return {
    serverId: 'srv-1',
    serverName: 'AlphaBox',
    serverOnline: true,
    projectName: 'imcodes',
    brainSession: 'deck_imcodes_brain',
    brainLabel: 'Brain',
    taskId: 'tsk_abc123',
    title: 'Fix login retry',
    status: 'working',
    flags: [],
    round: 1,
    checklist: { total: 4, implemented: 4, audited: 4 },
    createdAt: 1000,
    updatedAt: 2000,
    isTerminal: false,
    needsAttention: false,
    ...overrides,
  };
}

function makeFakeDb(rows: Record<string, unknown>): Database {
  return {
    queryOne: vi.fn(async (sql: string) => {
      if (sql.includes('FROM servers')) return rows.server ?? null;
      if (sql.includes('FROM cron_jobs')) return rows.cronJob ?? null;
      return null;
    }),
  } as unknown as Database;
}

describe('work-reports auto-ingest, digest, CloudDoc rollback & neutral plugin hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __setLoadedEnterpriseServerPluginForTests(null);
    createOrUpsertWorkReportMock.mockResolvedValue({
      status: 'ok',
      created: true,
      updated: true,
      report: { id: 'wr_new' } as WorkReportRecord,
    });
  });

  it('disables task-pair auto-ingest for all transitions (done, blocked, awaiting_brain_decision, needs_input, needs_attention, and errors)', async () => {
    const db = makeFakeDb({ server: { user_id: 'user-a', name: 'AlphaBox' } });
    const boomDb = {
      queryOne: vi.fn(async () => { throw new Error('db down'); }),
    } as unknown as Database;

    const cases: Array<{ dbArg: Database; prevRow: GlobalTaskSummaryRow | null; nextRow: GlobalTaskSummaryRow }> = [
      {
        dbArg: db,
        prevRow: makeTaskRow({ status: 'working' }),
        nextRow: makeTaskRow({ status: 'working', updatedAt: 3000 }),
      },
      {
        dbArg: db,
        prevRow: makeTaskRow({ brainSession: 'deck_test_preview_123_brain', status: 'working' }),
        nextRow: makeTaskRow({ brainSession: 'deck_test_preview_123_brain', status: 'done', isTerminal: true }),
      },
      {
        dbArg: db,
        prevRow: makeTaskRow({ status: 'working' }),
        nextRow: makeTaskRow({ status: 'done', isTerminal: true, liveSummary: 'Merged after R1 PASS', endedAt: 5000 }),
      },
      {
        dbArg: db,
        prevRow: makeTaskRow({ status: 'working' }),
        nextRow: makeTaskRow({ status: 'awaiting_brain_decision', needsAttention: true, round: 2, flags: ['needs_input'] }),
      },
      {
        dbArg: db,
        prevRow: makeTaskRow({ status: 'working' }),
        nextRow: makeTaskRow({ status: 'blocked', needsAttention: true }),
      },
      {
        dbArg: db,
        prevRow: makeTaskRow({ status: 'working' }),
        nextRow: makeTaskRow({ status: 'needs_input', needsAttention: true }),
      },
      {
        dbArg: db,
        prevRow: makeTaskRow({ status: 'working' }),
        nextRow: makeTaskRow({ status: 'needs_attention', needsAttention: true }),
      },
      {
        dbArg: boomDb,
        prevRow: null,
        nextRow: makeTaskRow({ status: 'done', isTerminal: true }),
      },
    ];

    for (const c of cases) {
      await expect(maybeAutoIngestTaskPairReport(c.dbArg, {
        serverId: 'srv-1',
        prevRow: c.prevRow,
        nextRow: c.nextRow,
      })).resolves.toEqual({ ingested: false, reason: 'disabled' });
    }
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(boomDb.queryOne).not.toHaveBeenCalled();
  });

  it('hard-blocks silent skips, cron failures, internal/self-managed/heartbeat/sub-session crons, and infra errors', async () => {
    for (const silent of ['skipped_ok', 'skipped_busy', 'skipped', 'precheck_skipped', 'cancelled', 'accepted', 'pending_dispatch']) {
      expect(classifyCronExecutionForWorkReport({ status: silent })).toBeNull();
    }
    for (const failure of ['error', 'failed', 'timeout']) {
      expect(classifyCronExecutionForWorkReport({ status: failure })).toBeNull();
      expect(classifyCronExecutionForWorkReport({ status: failure, receiptState: 'uncertain' })).toBeNull();
    }
    expect(classifyCronExecutionForWorkReport({ status: 'dispatched', receiptState: 'awaiting_receipt' })).toBeNull();
    expect(classifyCronExecutionForWorkReport({ status: 'dispatched', receiptState: 'uncertain' })).toBeNull();
    expect(classifyCronExecutionForWorkReport({ status: 'dispatched', receiptState: 'confirmed' })).toEqual({
      category: 'cron_report',
      outcome: 'success',
    });

    const baseJob = {
      id: 'job-1',
      user_id: 'user-a',
      server_id: 'srv-1',
      name: 'Nightly Check',
      action: JSON.stringify({ sessionName: 'deck_ops_brain' }),
      project_name: 'ops',
      completion_policy: 'recurring',
    };
    const db = makeFakeDb({ cronJob: baseJob, server: { name: 'AlphaBox' } });

    expect((await maybeAutoIngestCronReport(db, {
      serverId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-skip',
      status: 'skipped_ok',
      detail: 'healthy',
    })).ingested).toBe(false);

    expect((await maybeAutoIngestCronReport(db, {
      serverId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-err',
      status: 'error',
      detail: 'Disk full',
      receiptState: 'uncertain',
    })).ingested).toBe(false);

    for (const infraDetail of [
      'Cron target session not found',
      'daemon_offline',
      'daemon is offline',
      'share_revoked',
      'receipt_uncertain',
      'manual_dispatch_expired',
      'skipped_busy',
      'error',
      'failed',
      'timeout',
    ]) {
      expect((await maybeAutoIngestCronReport(db, {
        serverId: 'srv-1',
        jobId: 'job-1',
        executionId: 'exec-infra',
        status: 'dispatched',
        receiptState: 'confirmed',
        detail: infraDetail,
      })).reason).toBe('infra_error');
    }

    const blockedJobs = [
      { ...baseJob, completion_policy: 'until_complete' },
      { ...baseJob, name: 'Phase heartbeat check' },
      { ...baseJob, name: 'Service keepalive' },
      { ...baseJob, name: 'Runner watchdog' },
      { ...baseJob, action: JSON.stringify({ sessionName: 'deck_ops_brain', selfManaged: true }) },
      { ...baseJob, action: JSON.stringify({ sessionName: 'deck_ops_brain', message: '<imcodes-cron-control>tick</imcodes-cron-control>' }) },
      { ...baseJob, action: JSON.stringify({ sessionName: 'deck_ops_brain', type: 'supervision_cron_control' }) },
      { ...baseJob, action: JSON.stringify({ sessionName: 'deck_sub_pair_123' }) },
      // target_session_name overrides missing or main-session action.sessionName (matches job-dispatch.ts precedence)
      { ...baseJob, target_session_name: 'deck_sub_abc', action: '{}' },
      { ...baseJob, target_session_name: 'deck_sub_abc', action: JSON.stringify({ sessionName: 'deck_ops_brain' }) },
    ];
    for (const job of blockedJobs) {
      const blockedDb = makeFakeDb({ cronJob: job, server: { name: 'AlphaBox' } });
      const res = await maybeAutoIngestCronReport(blockedDb, {
        serverId: 'srv-1',
        jobId: 'job-1',
        executionId: 'exec-ok',
        status: 'completed',
        receiptState: 'confirmed',
        detail: 'ok',
      });
      expect(res.ingested).toBe(false);
    }
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    // target_session_name pointing to a main session overrides action.sessionName
    const mainOverrideDb = makeFakeDb({
      cronJob: {
        ...baseJob,
        target_session_name: 'deck_ops_brain',
        action: JSON.stringify({ sessionName: 'deck_sub_ignored' }),
      },
      server: { name: 'AlphaBox' },
    });
    const overrideRes = await maybeAutoIngestCronReport(mainOverrideDb, {
      serverId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-main-override',
      status: 'completed',
      receiptState: 'confirmed',
      detail: 'Daily summary ready',
    });
    expect(overrideRes.ingested).toBe(true);
    expect(createOrUpsertWorkReportMock).toHaveBeenLastCalledWith(
      mainOverrideDb,
      expect.objectContaining({
        input: expect.objectContaining({ sessionName: 'deck_ops_brain' }),
      }),
    );
    createOrUpsertWorkReportMock.mockClear();

    // Confirmed normal business cron still never populates risksOrDecisions
    const okRes = await maybeAutoIngestCronReport(db, {
      serverId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-biz',
      status: 'dispatched',
      receiptState: 'confirmed',
      detail: 'Daily backup complete',
    });
    expect(okRes.ingested).toBe(true);
    expect(createOrUpsertWorkReportMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        input: expect.objectContaining({
          dedupKey: 'cron_exec:exec-biz',
          outcome: 'success',
          category: 'cron_report',
          projectName: 'ops',
        }),
      }),
    );
    expect(createOrUpsertWorkReportMock.mock.calls[0]![1].input.structuredBody.risksOrDecisions).toBeUndefined();
  });

  it('aggregates daily digest accurately without recursively eating digests or leaking cross-owner deliverableIds', async () => {
    const digestDb = {
      queryOne: vi.fn(async () => ({
        total: 3,
        completed: 1,
        pending_decisions: 1,
        failures: 1,
        project_count: 1,
      })),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('GROUP BY proj')) {
          return [{ proj: 'alpha', total: 3, done: 1, issues: 2 }];
        }
        if (sql.includes('SELECT wr.outcome, wr.title')) {
          return [{ outcome: 'blocked', title: 'Need decision' }];
        }
        if (sql.includes('LATERAL unnest')) {
          return [{ deliverable_id: 'del-own' }];
        }
        return [];
      }),
    } as unknown as Database;

    const res = await generateWorkReportDigest(digestDb, {
      userId: 'user-a',
      nowMs: 1_700_086_400_000,
      input: { period: 'daily', scope: 'all' },
    });
    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.sourceCount).toBe(3);
    }
    const callInput = createOrUpsertWorkReportMock.mock.calls[0]![1].input;
    expect(callInput.outcome).toBe('blocked');
    expect(callInput.deliverableIds).toEqual(['del-own']);
    expect(callInput.structuredBody.metrics).toEqual(expect.arrayContaining([
      { label: 'Total', value: '3', tone: 'neutral' },
      { label: 'Completed', value: '1', tone: 'positive' },
      { label: 'Decisions', value: '1', tone: 'warning' },
      { label: 'Failures', value: '1', tone: 'danger' },
    ]));
  });

  it('re-exports CRON_RECEIPT_STATES consistently and cron execution updates do not auto-ingest work_reports', async () => {
    expect(REEXPORTED_CRON_RECEIPT_STATES).toBe(SHARED_CRON_RECEIPT_STATES);
    const baseNow = 1_700_100_000_000;
    const makeRaceDb = (updateChanges: number) => ({
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM cron_executions e')) {
          return {
            id: 'exec-race',
            status: 'dispatched',
            detail: null,
            created_at: baseNow - 60_000,
            receipt_state: SHARED_CRON_RECEIPT_STATES.ACCEPTED,
            occurrence_meta: JSON.stringify({ triggerKind: 'scheduled', dispatchedAttemptAt: baseNow - 3_600_000 }),
            next_run_at: baseNow - 10_000,
            expires_at: null,
            completion_policy: 'default',
          };
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: updateChanges })),
    }) as unknown as Database;

    const lost = await applyCronExecutionResult(makeRaceDb(0), {
      authenticatedServerId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-race',
      status: 'dispatched',
      ledgerState: 'accepted',
      detail: 'accepted',
      now: baseNow,
    });
    expect(lost.updated).toBe(false);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    const won = await applyCronExecutionResult(makeRaceDb(1), {
      authenticatedServerId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-race',
      status: 'dispatched',
      ledgerState: 'accepted',
      detail: 'accepted',
      now: baseNow,
    });
    expect(won.updated).toBe(true);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    const legacyDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('RETURNING id')) return { id: 'exec-legacy-7' };
        return null;
      }),
      execute: vi.fn(async () => ({ changes: 1 })),
    } as unknown as Database;
    const legacyRes = await applyCronExecutionResult(legacyDb, {
      authenticatedServerId: 'srv-1',
      jobId: 'job-1',
      status: 'error',
      detail: 'legacy crash',
      now: baseNow,
    });
    expect(legacyRes.updated).toBe(true);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();
  });

  it('dispatchJobNow still logs manual prepareCronAction error to cron_executions without auto-ingesting work_reports', async () => {
    const baseJob = {
      id: 'job-manual-err',
      server_id: 'srv-1',
      user_id: 'user-a',
      name: 'Manual Broken Job',
      cron_expr: '0 9 * * *',
      action: '{not-valid-json',
      enabled: 1,
      status: 'active',
      target_role: 'brain',
      target_session_name: 'deck_ops_brain',
      project_name: 'ops',
      last_run_at: null,
      next_run_at: null,
      created_at: 1000,
      updated_at: 1000,
    } as unknown as DbCronJob;

    const insertedIds: string[] = [];
    const okDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM cron_jobs')) return { id: baseJob.id, user_id: baseJob.user_id, server_id: baseJob.server_id, name: baseJob.name, action: baseJob.action };
        if (sql.includes('FROM servers')) return { name: 'AlphaBox' };
        if (sql.includes('FROM users')) return { id: 'user-a', status: 'active' };
        return null;
      }),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO cron_executions')) {
          insertedIds.push(String(params[0]));
          return { changes: 1 };
        }
        return { changes: 0 };
      }),
    } as unknown as Database;

    await expect(
      dispatchJobNow(
        { DB: okDb } as unknown as Env,
        baseJob,
        { skipReload: true, verifiedProvenance: { ok: true, row: { creator_user_id: 'user-a', shared: false } } },
      ),
    ).rejects.toThrow();
    expect(insertedIds).toHaveLength(1);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    const failDb = {
      ...okDb,
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('INSERT INTO cron_executions')) {
          throw new Error('insert failed');
        }
        return { changes: 0 };
      }),
    } as unknown as Database;

    await expect(
      dispatchJobNow(
        { DB: failDb } as unknown as Env,
        baseJob,
        { skipReload: true, verifiedProvenance: { ok: true, row: { creator_user_id: 'user-a', shared: false } } },
      ),
    ).rejects.toThrow();
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();
  });

  it('deletes CloudDoc blob ONLY on definite pre-commit errors, never on unknown commit outcomes, and rejects unauthorized folderId', async () => {
    const deleteMock = vi.fn().mockResolvedValue(undefined);
    const storage = {
      write: vi.fn().mockResolvedValue({ sizeBytes: 120, sha256: 'abc' }),
      read: vi.fn(),
      exists: vi.fn(),
      delete: deleteMock,
    } as unknown as CloudDocStorage;

    getCloudDocFolderByIdMock.mockResolvedValueOnce(null);
    const badFolder = await exportWorkReportsToCloudDoc({} as Database, storage, {
      userId: 'user-a',
      input: { folderId: 'folder-other-user' },
    });
    expect(badFolder).toEqual({ status: 'forbidden' });
    expect(storage.write).not.toHaveBeenCalled();

    // Definite pre-commit PG error (42P01) -> deletes orphaned blob
    listWorkReportsForExportMock.mockResolvedValueOnce([]);
    insertCloudDocMock.mockRejectedValueOnce(Object.assign(new Error('insert failed'), { code: '42P01' }));
    const failed = await exportWorkReportsToCloudDoc({} as Database, storage, {
      userId: 'user-a',
      input: { name: 'report.md' },
    });
    expect(failed).toEqual({ status: 'error', code: 'cloud_doc_db_error' });
    expect(deleteMock).toHaveBeenCalledTimes(1);

    // Unknown commit outcome (no PG code, e.g. connection dropped after commit) -> MUST keep blob!
    deleteMock.mockClear();
    listWorkReportsForExportMock.mockResolvedValueOnce([]);
    insertCloudDocMock.mockRejectedValueOnce(new Error('connection terminated unexpectedly'));
    const unknown = await exportWorkReportsToCloudDoc({} as Database, storage, {
      userId: 'user-a',
      input: { name: 'report.md' },
    });
    expect(unknown).toEqual({ status: 'error', code: 'cloud_doc_db_error' });
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('degrades neutral optional plugin hooks cleanly when absent and forces viewer role when loaded', async () => {
    expect(await resolveEnterpriseWorkReportExtraAccess({} as Database, 'user-a')).toEqual([]);
    await expect(notifyEnterpriseWorkReportSaved({} as Database, { id: 'wr_1', ownerUserId: 'user-a' } as WorkReportRecord)).resolves.toBeUndefined();

    const onSaved = vi.fn().mockRejectedValue(new Error('plugin error swallowed'));
    __setLoadedEnterpriseServerPluginForTests({
      id: 'test-plugin',
      resolveWorkReportExtraAccess: async () => [{
        ownerUserId: 'user-b',
        ownerDisplayName: 'Bob',
        groupId: 'grp-1',
        groupName: 'Engineering',
      }],
      onWorkReportSaved: onSaved,
    } as never);

    const entries = await resolveEnterpriseWorkReportExtraAccess({} as Database, 'user-a');
    expect(entries).toEqual([{
      ownerUserId: 'user-b',
      ownerDisplayName: 'Bob',
      groupId: 'grp-1',
      groupName: 'Engineering',
      role: 'viewer',
    }]);
    await expect(notifyEnterpriseWorkReportSaved({} as Database, { id: 'wr_1', ownerUserId: 'user-a' } as WorkReportRecord)).resolves.toBeUndefined();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
