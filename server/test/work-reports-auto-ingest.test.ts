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

  it('auto-ingests meaningful task-pair done and attention transitions, skips unchanged heartbeats and test sessions', async () => {
    const db = makeFakeDb({ server: { user_id: 'user-a', name: 'AlphaBox' } });

    // Unchanged heartbeat -> no report
    const noChange = await maybeAutoIngestTaskPairReport(db, {
      serverId: 'srv-1',
      prevRow: makeTaskRow({ status: 'working' }),
      nextRow: makeTaskRow({ status: 'working', updatedAt: 3000 }),
    });
    expect(noChange.ingested).toBe(false);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    // Test session -> skipped cleanly
    const testSkip = await maybeAutoIngestTaskPairReport(db, {
      serverId: 'srv-1',
      prevRow: makeTaskRow({ brainSession: 'deck_test_preview_123_brain', status: 'working' }),
      nextRow: makeTaskRow({ brainSession: 'deck_test_preview_123_brain', status: 'done', isTerminal: true }),
    });
    expect(testSkip.ingested).toBe(false);
    expect(testSkip.reason).toBe('test_session');

    // Transition working -> done (complete checklist) => success
    const doneRes = await maybeAutoIngestTaskPairReport(db, {
      serverId: 'srv-1',
      prevRow: makeTaskRow({ status: 'working' }),
      nextRow: makeTaskRow({
        status: 'done',
        isTerminal: true,
        liveSummary: 'Merged after R1 PASS',
        endedAt: 5000,
      }),
    });
    expect(doneRes.ingested).toBe(true);
    expect(createOrUpsertWorkReportMock).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({
        userId: 'user-a',
        resetUnreadOnChange: false,
        input: expect.objectContaining({
          dedupKey: 'task_pair:srv-1:tsk_abc123:done',
          category: 'task_result',
          outcome: 'success',
          sourceKind: 'task_pair',
        }),
      }),
    );

    // Repeated done replay -> no duplicate call
    createOrUpsertWorkReportMock.mockClear();
    const replayDone = await maybeAutoIngestTaskPairReport(db, {
      serverId: 'srv-1',
      prevRow: makeTaskRow({ status: 'done', isTerminal: true }),
      nextRow: makeTaskRow({ status: 'done', isTerminal: true, updatedAt: 9000 }),
    });
    expect(replayDone.ingested).toBe(false);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    // Transition working -> blocked/needs_attention => decision_request / blocked
    const attRes = await maybeAutoIngestTaskPairReport(db, {
      serverId: 'srv-1',
      prevRow: makeTaskRow({ status: 'working' }),
      nextRow: makeTaskRow({ status: 'awaiting_brain_decision', needsAttention: true, round: 2, flags: ['needs_input'] }),
    });
    expect(attRes.ingested).toBe(true);
    expect(createOrUpsertWorkReportMock).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({
        input: expect.objectContaining({
          dedupKey: 'task_pair:srv-1:tsk_abc123:attention:r2',
          category: 'decision_request',
          outcome: 'blocked',
        }),
      }),
    );

    // DB error must never throw
    const boomDb = {
      queryOne: vi.fn(async () => { throw new Error('db down'); }),
    } as unknown as Database;
    await expect(maybeAutoIngestTaskPairReport(boomDb, {
      serverId: 'srv-1',
      prevRow: null,
      nextRow: makeTaskRow({ status: 'done', isTerminal: true }),
    })).resolves.toEqual({ ingested: false, reason: 'error' });
  });

  it('strictly skips 0-token silent cron skips and ingests confirmed completions & failures', async () => {
    for (const silent of ['skipped_ok', 'skipped_busy', 'skipped', 'precheck_skipped', 'cancelled', 'accepted', 'pending_dispatch']) {
      expect(classifyCronExecutionForWorkReport({ status: silent })).toBeNull();
    }
    expect(classifyCronExecutionForWorkReport({ status: 'dispatched', receiptState: 'awaiting_receipt' })).toBeNull();
    expect(classifyCronExecutionForWorkReport({ status: 'dispatched', receiptState: 'confirmed' })).toEqual({
      category: 'cron_report',
      outcome: 'success',
    });
    expect(classifyCronExecutionForWorkReport({ status: 'error', receiptState: 'uncertain' })).toEqual({
      category: 'incident_alert',
      outcome: 'failed',
    });

    const db = makeFakeDb({
      cronJob: { id: 'job-1', user_id: 'user-a', server_id: 'srv-1', name: 'Nightly Check', action: JSON.stringify({ sessionName: 'deck_ops_brain' }) },
      server: { name: 'AlphaBox' },
    });
    const skipped = await maybeAutoIngestCronReport(db, {
      serverId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-skip',
      status: 'skipped_ok',
      detail: 'healthy',
    });
    expect(skipped.ingested).toBe(false);
    expect(createOrUpsertWorkReportMock).not.toHaveBeenCalled();

    const failed = await maybeAutoIngestCronReport(db, {
      serverId: 'srv-1',
      jobId: 'job-1',
      executionId: 'exec-err',
      status: 'error',
      detail: 'Disk full',
      receiptState: 'uncertain',
    });
    expect(failed.ingested).toBe(true);
    expect(createOrUpsertWorkReportMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        userId: 'user-a',
        input: expect.objectContaining({
          dedupKey: 'cron_exec:exec-err',
          category: 'incident_alert',
          outcome: 'failed',
          sourceKind: 'cron_job',
        }),
      }),
    );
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

  it('re-exports CRON_RECEIPT_STATES consistently and skips false cron ingest when conditional update loses race', async () => {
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
        if (sql.includes('FROM cron_jobs')) {
          return { id: 'job-1', user_id: 'user-a', server_id: 'srv-1', name: 'Job', action: '{}' };
        }
        if (sql.includes('FROM servers')) {
          return { name: 'AlphaBox' };
        }
        return null;
      }),
      execute: vi.fn(async () => ({ changes: updateChanges })),
    }) as unknown as Database;

    // Lost race (changes === 0): MUST NOT emit a false failure report!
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

    // Won race (changes === 1): emits exactly one failure report!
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
    expect(createOrUpsertWorkReportMock).toHaveBeenCalledTimes(1);

    // Legacy no-executionId receipt uses RETURNING id and ingests report!
    createOrUpsertWorkReportMock.mockClear();
    const legacyDb = {
      query: async () => [],
      exec: async () => {},
      close: async () => {},
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('RETURNING id')) return { id: 'exec-legacy-7' };
        if (sql.includes('FROM cron_jobs')) {
          return { id: 'job-1', user_id: 'user-a', server_id: 'srv-1', name: 'Legacy Job', action: '{}' };
        }
        if (sql.includes('FROM servers')) return { name: 'AlphaBox' };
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
    expect(createOrUpsertWorkReportMock).toHaveBeenCalledWith(
      legacyDb,
      expect.objectContaining({
        input: expect.objectContaining({ dedupKey: 'cron_exec:exec-legacy-7', outcome: 'failed' }),
      }),
    );
  });

  it('dispatchJobNow ingests manual prepareCronAction error once when INSERT succeeds and 0 times when INSERT fails', async () => {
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
    expect(createOrUpsertWorkReportMock).toHaveBeenCalledTimes(1);
    expect(createOrUpsertWorkReportMock).toHaveBeenCalledWith(
      okDb,
      expect.objectContaining({
        input: expect.objectContaining({
          dedupKey: `cron_exec:${insertedIds[0]}`,
          outcome: 'failed',
          category: 'incident_alert',
        }),
      }),
    );

    // When INSERT throws, logExecution returns false and MUST emit 0 work reports!
    createOrUpsertWorkReportMock.mockClear();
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
