import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  WORK_REPORTS_API_PATH,
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_ERRORS,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_SOURCE_KINDS,
  type SubmitWorkReportInput,
} from '../../shared/work-reports.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type { CloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import {
  WORK_REPORT_COALESCE_WINDOW_MS,
  classifyInternalSupervisionReportNoise,
  extractDedupKeyStem,
  findCoalesceCandidate,
  hasVolatileDedupKeySuffix,
  normalizeWorkReportTitleForCoalesce,
  shouldAttemptWorkReportCoalesce,
} from '../src/work-reports/submission-guard.js';

const dispatchMock = vi.fn(async () => {});

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-a');
    c.set('role', 'member');
    await next();
  },
  resolveServerRole: vi.fn(async () => 'owner'),
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: vi.fn(async (c: { get: (k: string) => string }) => ({
    ok: true,
    kind: 'browser',
    actorUserId: c.get('userId') ?? 'user-a',
  })),
  daemonScopeFailure: (c: { json: (body: unknown, status: number) => Response }, res: { error: string; reason: string; status: number }) => (
    c.json({ error: res.error, reason: res.reason }, res.status)
  ),
}));

vi.mock('../src/routes/timeline-session-access.js', () => ({
  authorizeTimelineSession: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/enterprise-host.js', () => ({
  resolveEnterpriseWorkReportExtraAccess: vi.fn(async () => []),
  notifyEnterpriseWorkReportSaved: vi.fn(async () => {}),
}));

vi.mock('../src/channels/notifications.js', () => ({
  dispatchWorkReportToChannels: (...args: unknown[]) => dispatchMock(...args),
}));

import { createOrUpsertWorkReport } from '../src/db/work-reports.js';
import { createWorkReportsRoutes } from '../src/routes/work-reports.js';

interface StoredRow {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  session_label: string | null;
  project_name: string | null;
  project_dir: string | null;
  source_kind: string;
  source_ref: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  category: string;
  outcome: string;
  title: string;
  summary: string;
  structured_body_json: string;
  deliverable_ids_json: string;
  tags_json: string;
  dedup_key: string | null;
  review_status: string;
  starred: boolean;
  starred_at: number | null;
  user_note: string;
  reported_at: number;
  created_at: number;
  updated_at: number;
}

function makeInMemoryWorkReportsDb() {
  const rows: StoredRow[] = [];

  const filterCandidates = (sql: string, params: unknown[]) => {
    const userId = params[0] as string;
    const windowStart = Number(params[1]);
    const windowEnd = Number(params[2]);
    const serverId = (params[3] as string | null) ?? null;
    let out = rows.filter(
      (r) =>
        r.user_id === userId
        && r.reported_at >= windowStart
        && r.reported_at <= windowEnd
        && r.server_id === serverId,
    );
    if (sql.includes('session_name = $5')) {
      const sessionName = params[4] as string;
      out = out.filter((r) => r.session_name === sessionName);
    } else if (sql.includes('session_name IS NULL AND project_name = $5')) {
      const projectName = params[4] as string;
      out = out.filter((r) => r.session_name === null && r.project_name === projectName);
    } else if (sql.includes('session_name IS NULL AND project_name IS NULL')) {
      out = out.filter((r) => r.session_name === null && r.project_name === null);
    }
    out.sort((a, b) => (b.reported_at - a.reported_at) || b.id.localeCompare(a.id));
    const limit = Number(params[params.length - 1] ?? 30);
    return out.slice(0, limit).map((r) => ({ ...r }));
  };

  const db = {
    query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (sql.includes('FROM work_reports') && sql.includes('reported_at >= $2')) {
        return filterCandidates(sql, params) as T[];
      }
      if (sql.includes('FROM deliverables')) return [];
      if (sql.includes('FROM servers')) return [];
      if (sql.includes('FROM sessions')) return [];
      if (sql.includes('FROM sub_sessions')) return [];
      return [];
    },
    queryOne: async <T,>(sql: string, params: unknown[] = []): Promise<T | null> => {
      if (sql.startsWith('INSERT INTO work_reports')) {
        const row: StoredRow = {
          id: params[0] as string,
          user_id: params[1] as string,
          server_id: (params[2] as string | null) ?? null,
          server_name: (params[3] as string | null) ?? null,
          session_name: (params[4] as string | null) ?? null,
          session_label: (params[5] as string | null) ?? null,
          project_name: (params[6] as string | null) ?? null,
          project_dir: (params[7] as string | null) ?? null,
          source_kind: params[8] as string,
          source_ref: (params[9] as string | null) ?? null,
          subject_kind: (params[10] as string | null) ?? null,
          subject_id: (params[11] as string | null) ?? null,
          category: params[12] as string,
          outcome: params[13] as string,
          title: params[14] as string,
          summary: params[15] as string,
          structured_body_json: params[16] as string,
          deliverable_ids_json: params[17] as string,
          tags_json: params[18] as string,
          dedup_key: (params[19] as string | null) ?? null,
          review_status: params[20] as string,
          starred: Boolean(params[21]),
          starred_at: (params[22] as number | null) ?? null,
          user_note: params[23] as string,
          reported_at: Number(params[24]),
          created_at: Number(params[25]),
          updated_at: Number(params[26]),
        };
        rows.push(row);
        return { ...row } as T;
      }
      if (sql.startsWith('UPDATE work_reports')) {
        const id = params[23] as string;
        const userId = params[24] as string;
        const row = rows.find((r) => r.id === id && r.user_id === userId);
        if (!row) return null;
        row.server_id = (params[0] as string | null) ?? null;
        row.server_name = (params[1] as string | null) ?? null;
        row.session_name = (params[2] as string | null) ?? null;
        row.session_label = (params[3] as string | null) ?? null;
        row.project_name = (params[4] as string | null) ?? null;
        row.project_dir = (params[5] as string | null) ?? null;
        row.source_kind = params[6] as string;
        row.source_ref = (params[7] as string | null) ?? null;
        row.subject_kind = (params[8] as string | null) ?? null;
        row.subject_id = (params[9] as string | null) ?? null;
        row.category = params[10] as string;
        row.outcome = params[11] as string;
        row.title = params[12] as string;
        row.summary = params[13] as string;
        row.structured_body_json = params[14] as string;
        row.deliverable_ids_json = params[15] as string;
        row.tags_json = params[16] as string;
        row.review_status = params[17] as string;
        row.starred = Boolean(params[18]);
        row.starred_at = (params[19] as number | null) ?? null;
        row.user_note = params[20] as string;
        row.reported_at = Number(params[21]);
        row.updated_at = Number(params[22]);
        return { ...row } as T;
      }
      if (sql.includes('WHERE user_id = $1 AND dedup_key = $2')) {
        const found = rows.find((r) => r.user_id === params[0] && r.dedup_key === params[1]);
        return found ? ({ ...found } as T) : null;
      }
      if (sql.includes('WHERE id = $1 AND user_id = $2')) {
        const found = rows.find((r) => r.id === params[0] && r.user_id === params[1]);
        return found ? ({ ...found } as T) : null;
      }
      return null;
    },
    execute: async () => ({ changes: 0 }),
    transaction: async <T,>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
  };

  return { db: db as unknown as Database, rows };
}

function makeApp(db: Database) {
  const storage = {} as CloudDocStorage;
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.use('*', async (c, next) => {
    c.env = { ...(c.env ?? {}), DB: db } as Env;
    await next();
  });
  app.route('/api', createWorkReportsRoutes(storage));
  return app;
}

describe('work-reports submission guard', () => {
  beforeEach(() => {
    dispatchMock.mockClear();
  });

  it('blocks real-world vm-99 pair queue census and vm-97 supervision noise samples', () => {
    const noiseSamples: SubmitWorkReportInput[] = [
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.CRON_REPORT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '配对队列普查',
        summary: '41 项全部 queued，workspace preparation failed',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.CRON_REPORT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '本仓库配对运行普查',
        summary: 'pair_list 返回 41 项排队',
        dedupKey: 'pair-census-2026-12-30-execution-e48f609d880ac22fd1e79697',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '本仓库配对普查执行受阻',
        summary: '检查任务对状态受阻',
        dedupKey: 'pair-census-2026-12-30-38dfdf89c606c132ecfb0077',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.ATTENTION,
        title: '生产并发与阶段推进实况',
        summary: '并发上限已满，运行中 0',
        dedupKey: 'supervision-2026-12-30-phase',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.ATTENTION,
        title: '阶段推进',
        summary: '执行 ID 后缀的日期监督键',
        dedupKey: 'supervision-2026-12-30-phase-execution-e48f609d880ac22fd1e79697',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.TASK_RESULT,
        outcome: WORK_REPORT_OUTCOMES.ATTENTION,
        title: '运行任务监督实测简报',
        summary: 'supervision heartbeat keepalive 巡检',
        dedupKey: 'supervision:srv-97:hb',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
        category: WORK_REPORT_CATEGORIES.DECISION_REQUEST,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: 'Explicit internal prefix blocked even for decision_request',
        dedupKey: 'task_pair:srv-1:tsk_1:attention:r2',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.CRON_REPORT,
        outcome: WORK_REPORT_OUTCOMES.FAILED,
        title: 'Routine cron execution failure',
        dedupKey: 'cron_exec:exec-123456',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
        category: WORK_REPORT_CATEGORIES.TASK_RESULT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '执行池巡检',
        summary: 'execution_pool 排队等待空闲会话',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.CRON_REPORT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '监督心跳巡检',
        summary: '运行中 0，排队 41',
      },
    ];

    for (const sample of noiseSamples) {
      const res = classifyInternalSupervisionReportNoise(sample);
      expect(res.blocked, JSON.stringify(sample)).toBe(true);
    }
  });

  it('never blocks legitimate business incidents, releases, digests, milestones, or owner decisions', () => {
    const legitimateSamples: SubmitWorkReportInput[] = [
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.INCIDENT_ALERT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '广州节点带宽跌落',
        summary: '出口带宽低于阈值，影响实时流量，等待线路商恢复',
        dedupKey: 'gz-bandwidth-drop',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.INCIDENT_ALERT,
        outcome: WORK_REPORT_OUTCOMES.FAILED,
        title: '生产监控服务不可用',
        summary: 'Prometheus 采集链路中断',
        dedupKey: 'supervision-service-outage',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '广州出口扩容阶段推进实况',
        summary: '二期设备已上架，等待割接窗口',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '每日支付队列健康简报',
        summary: '支付处理正常，积压已清零',
        dedupKey: 'supervision-payments-queue',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '每日机房链路心跳简报',
        summary: '骨干链路心跳正常',
        dedupKey: 'supervision-network-heartbeat',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '二期割接计划进展',
        summary: '切换窗口已确认',
        dedupKey: 'supervision-dc-migration-phase-2',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '每日机房链路心跳简报',
        summary: '骨干链路心跳正常',
        dedupKey: 'supervision-2026-12-30-network-heartbeat',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '二期割接计划进展',
        summary: '切换窗口已确认',
        dedupKey: 'supervision-2026-12-30-dc-migration-phase-2',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
        category: WORK_REPORT_CATEGORIES.PUBLISH_REPORT,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: 'iOS 1.6.2 正式发布完成',
        summary: '已提交 App Store 并通过审核上线',
        dedupKey: 'release-1.6.2',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '每日营收与线路质量简报',
        summary: '营收环比 +12%，平均延迟 28ms，无重大丢包',
        dedupKey: 'daily-2026-12-30',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
        category: WORK_REPORT_CATEGORIES.TASK_RESULT,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '完成季度账务对账与交付包归档',
        summary: '3 份 Excel 报表与核对结论已归档至云文档',
      },
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.MCP,
        category: WORK_REPORT_CATEGORIES.DECISION_REQUEST,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '是否启用备用跨境线路扩容',
        summary: '晚高峰利用率达到 92%，建议新增 200Mbps 备线',
      },
    ];

    for (const sample of legitimateSamples) {
      expect(classifyInternalSupervisionReportNoise(sample), JSON.stringify(sample)).toEqual({ blocked: false });
    }
  });

  it('strips only volatile execution/hash/timestamp suffixes and preserves stable business dedupKeys', () => {
    expect(extractDedupKeyStem('pair-census-2026-12-30-execution-e48f609d880ac22fd1e79697')).toBe('pair-census-2026-12-30');
    expect(hasVolatileDedupKeySuffix('pair-census-2026-12-30-execution-e48f609d880ac22fd1e79697')).toBe(true);
    expect(extractDedupKeyStem('disk-alert-execution-aaa111111111')).toBe('disk-alert');
    expect(extractDedupKeyStem('disk-alert-execution-bbb222222222')).toBe('disk-alert');
    expect(extractDedupKeyStem('disk-alert-38dfdf89c606c132ecfb0077')).toBe('disk-alert');
    expect(extractDedupKeyStem('disk-alert-1798617162566')).toBe('disk-alert');
    expect(extractDedupKeyStem('disk-alert-run-abc123')).toBe('disk-alert');

    // Stable keys must NOT be truncated or force-coalesced.
    for (const stableKey of ['release-1.6.2', 'daily-2026-12-30', 'node-101']) {
      expect(extractDedupKeyStem(stableKey)).toBe(stableKey);
      expect(hasVolatileDedupKeySuffix(stableKey)).toBe(false);
      expect(shouldAttemptWorkReportCoalesce({
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.CRON_REPORT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        dedupKey: stableKey,
        title: '稳定键告警',
      })).toBe(false);
    }

    expect(normalizeWorkReportTitleForCoalesce('  广州节点带宽跌落！  ')).toBe('广州节点带宽跌落');

    // Conflicting explicit stable stems must NOT match via title fallback.
    expect(findCoalesceCandidate(
      [{ dedup_key: 'daily-2026-12-29', title: '每日营收简报', category: 'digest', outcome: 'success' }],
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.DIGEST,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '每日营收简报',
        dedupKey: 'daily-2026-12-30',
      },
    )).toBeNull();

    // Non-alert success milestones sharing a volatile-stripped stem must NOT overwrite different titles.
    expect(findCoalesceCandidate(
      [{ dedup_key: 'delivery-execution-aaa111111111', title: '广州上线完成', category: 'task_result', outcome: 'success' }],
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.TASK_RESULT,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '上海上线完成',
        dedupKey: 'delivery-execution-bbb222222222',
      },
    )).toBeNull();

    // An incident_alert must NEVER overwrite a completed task_result milestone sharing a volatile stem.
    expect(findCoalesceCandidate(
      [{ dedup_key: 'delivery-execution-aaaaaaaa', title: '广州上线完成', category: 'task_result', outcome: 'success' }],
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.INCIDENT_ALERT,
        outcome: WORK_REPORT_OUTCOMES.BLOCKED,
        title: '上海发布阻塞',
        dedupKey: 'delivery-execution-bbbbbbbb',
      },
    )).toBeNull();

    // Reverse direction: a completed task_result must NOT overwrite an incident_alert with a different title.
    expect(findCoalesceCandidate(
      [{ dedup_key: 'delivery-execution-aaaaaaaa', title: '上海发布阻塞', category: 'incident_alert', outcome: 'blocked' }],
      {
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        category: WORK_REPORT_CATEGORIES.TASK_RESULT,
        outcome: WORK_REPORT_OUTCOMES.SUCCESS,
        title: '广州上线完成',
        dedupKey: 'delivery-execution-bbbbbbbb',
      },
    )).toBeNull();
  });

  it('rejects internal supervision noise with HTTP 400 on POST /api/work-reports', async () => {
    const { db, rows } = makeInMemoryWorkReportsDb();
    const app = makeApp(db);

    const res = await app.request(WORK_REPORTS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-99',
        sessionName: 'deck_soft_dev_rules_brain',
        sourceKind: 'cron_job',
        category: 'cron_report',
        outcome: 'blocked',
        title: '本仓库配对运行普查',
        summary: '41 项全部 queued，workspace preparation failed',
        dedupKey: 'pair-census-2026-12-30-execution-e48f609d880ac22fd1e79697',
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; detail: string };
    expect(body.error).toBe(WORK_REPORT_ERRORS.INVALID_PAYLOAD);
    expect(body.detail).toContain('Global Task Mode');
    expect(rows).toHaveLength(0);
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it('coalesces repeated 24h alerts with missing or volatile dedupKeys in place without resetting read or re-notifying', async () => {
    const { db, rows } = makeInMemoryWorkReportsDb();
    const app = makeApp(db);
    const baseTs = Date.now() - 1_200_000;

    // 1) Initial legitimate incident creates 1 card and notifies channels once.
    const r1 = await app.request(WORK_REPORTS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-gz',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '广州节点带宽跌落',
        summary: '第 1 次检测：出口 120Mbps',
        dedupKey: 'disk-alert-execution-aaa111111111',
        reportedAt: baseTs,
      }),
    });
    expect(r1.status).toBe(201);
    expect(rows).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const firstId = rows[0]!.id;

    // Simulate user marking the card read.
    rows[0]!.review_status = 'read';

    // 2) Repeat with a different random execution suffix -> coalesces into same card, stays 'read', no duplicate push.
    const r2 = await app.request(WORK_REPORTS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-gz',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '广州节点带宽跌落',
        summary: '第 2 次检测：出口 115Mbps',
        dedupKey: 'disk-alert-execution-bbb222222222',
        reportedAt: baseTs + 300_000,
      }),
    });
    expect(r2.status).toBe(200);
    const j2 = await r2.json() as { created: boolean; updated: boolean; report: { id: string; summary: string; reviewStatus: string } };
    expect(j2.created).toBe(false);
    expect(j2.updated).toBe(true);
    expect(j2.report.id).toBe(firstId);
    expect(j2.report.summary).toBe('第 2 次检测：出口 115Mbps');
    expect(j2.report.reviewStatus).toBe('read');
    expect(rows).toHaveLength(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);

    // 3) Repeat with missing dedupKey -> still coalesces into the same card by normalized title.
    const r3 = await app.request(WORK_REPORTS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-gz',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '  广州节点带宽跌落！ ',
        summary: '第 3 次检测：出口 110Mbps',
        reportedAt: baseTs + 600_000,
      }),
    });
    expect(r3.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toBe('第 3 次检测：出口 110Mbps');
    expect(rows[0]!.review_status).toBe('read');
    expect(dispatchMock).toHaveBeenCalledTimes(1);

    // 4) Material outcome change (blocked -> failed) coalesces in place AND marks unread for attention.
    const r4 = await app.request(WORK_REPORTS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-gz',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'failed',
        title: '广州节点带宽跌落',
        summary: '第 4 次检测：完全中断',
        reportedAt: baseTs + 900_000,
      }),
    });
    expect(r4.status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.review_status).toBe('unread');
    expect(rows[0]!.outcome).toBe('failed');
  });

  it('does not coalesce across different users, servers, titles, stable keys, or beyond 24h window', async () => {
    const { db, rows } = makeInMemoryWorkReportsDb();
    const baseTs = 1_700_000_000_000;

    await createOrUpsertWorkReport(db, {
      userId: 'user-a',
      input: {
        serverId: 'srv-1',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '广州节点带宽跌落',
        summary: 'Initial',
        reportedAt: baseTs,
      },
    });
    // Different user
    await createOrUpsertWorkReport(db, {
      userId: 'user-b',
      input: {
        serverId: 'srv-1',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '广州节点带宽跌落',
        summary: 'Other user',
        reportedAt: baseTs + 1000,
      },
    });
    // Different server
    await createOrUpsertWorkReport(db, {
      userId: 'user-a',
      input: {
        serverId: 'srv-2',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '广州节点带宽跌落',
        summary: 'Other server',
        reportedAt: baseTs + 1000,
      },
    });
    // Different title
    await createOrUpsertWorkReport(db, {
      userId: 'user-a',
      input: {
        serverId: 'srv-1',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '上海节点磁盘告警',
        summary: 'Different issue',
        reportedAt: baseTs + 1000,
      },
    });
    // Beyond 24h window
    await createOrUpsertWorkReport(db, {
      userId: 'user-a',
      input: {
        serverId: 'srv-1',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'incident_alert',
        outcome: 'blocked',
        title: '广州节点带宽跌落',
        summary: 'Next day occurrence',
        reportedAt: baseTs + WORK_REPORT_COALESCE_WINDOW_MS + 1,
      },
    });
    // Stable distinct dedupKeys on consecutive days
    await createOrUpsertWorkReport(db, {
      userId: 'user-a',
      input: {
        serverId: 'srv-1',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'cron_report',
        outcome: 'success',
        title: '每日营收简报',
        dedupKey: 'daily-2026-12-29',
        reportedAt: baseTs,
      },
    });
    await createOrUpsertWorkReport(db, {
      userId: 'user-a',
      input: {
        serverId: 'srv-1',
        sessionName: 'deck_ops_brain',
        sourceKind: 'cron_job',
        category: 'cron_report',
        outcome: 'success',
        title: '每日营收简报',
        dedupKey: 'daily-2026-12-30',
        reportedAt: baseTs + 3600_000,
      },
    });

    expect(rows).toHaveLength(7);
  });

  it('anchors 24h window to server now, ignores historical backfill and out-of-order older payloads, and advances reported_at on identical-content repeats', async () => {
    vi.useFakeTimers();
    try {
      const t0 = 1_750_000_000_000;
      vi.setSystemTime(t0);
      const { db, rows } = makeInMemoryWorkReportsDb();
      const app = makeApp(db);

      // 1) Initial alert at t0.
      const r1 = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '恒定内容',
          reportedAt: t0,
        }),
      });
      expect(r1.status).toBe(201);
      expect(dispatchMock).toHaveBeenCalledTimes(1);
      rows[0]!.review_status = 'read';

      // 2) Delayed out-of-order older payload (t0 - 10m) must NOT overwrite or regress card.
      vi.setSystemTime(t0 + 60_000);
      const rOlder = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '迟到旧数据',
          reportedAt: t0 - 600_000,
        }),
      });
      expect(rOlder.status).toBe(200);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary).toBe('恒定内容');
      expect(rows[0]!.reported_at).toBe(t0);

      // 3) Historical backfill 3 days ago must NOT coalesce into today's card.
      const rBackfill = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '三天前历史补报',
          reportedAt: t0 - 3 * WORK_REPORT_COALESCE_WINDOW_MS,
        }),
      });
      expect(rBackfill.status).toBe(201);
      expect(rows).toHaveLength(2);

      // 4) Identical-content repeat at t0 + 12h advances reported_at while keeping 'read' and created=false.
      const t12 = t0 + 12 * 3600_000;
      vi.setSystemTime(t12);
      const r12 = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '恒定内容',
          reportedAt: t12,
        }),
      });
      expect(r12.status).toBe(200);
      expect(rows).toHaveLength(2);
      const currentCard = rows.find((r) => r.summary === '恒定内容')!;
      expect(currentCard.reported_at).toBe(t12);
      expect(currentCard.review_status).toBe('read');

      // 5) Identical-content repeat at t0 + 30h (18h after t12, >24h after t0) MUST still coalesce!
      const t30 = t0 + 30 * 3600_000;
      vi.setSystemTime(t30);
      const r30 = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '恒定内容',
          reportedAt: t30,
        }),
      });
      expect(r30.status).toBe(200);
      expect(rows).toHaveLength(2);
      expect(currentCard.reported_at).toBe(t30);
      expect(currentCard.review_status).toBe('read');

      // 6) Client clock +6m ahead must be clamped to server now so a normal report 1s later
      //    still finds the same card instead of spawning a duplicate and re-notifying.
      const tSkewNow = t30 + 10_000;
      vi.setSystemTime(tSkewNow);
      const rFast = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '快时钟上报',
          reportedAt: tSkewNow + 6 * 60_000,
        }),
      });
      expect(rFast.status).toBe(200);
      expect(currentCard.reported_at).toBe(tSkewNow);
      expect(rows).toHaveLength(2);

      vi.setSystemTime(tSkewNow + 1000);
      const rAfterFast = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-gz',
          sessionName: 'deck_ops_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '广州节点带宽跌落',
          summary: '正常时钟续报',
          reportedAt: tSkewNow + 1000,
        }),
      });
      expect(rAfterFast.status).toBe(200);
      expect(rows).toHaveLength(2);
      expect(currentCard.summary).toBe('正常时钟续报');
      expect(currentCard.reported_at).toBe(tSkewNow + 1000);
      expect(dispatchMock).toHaveBeenCalledTimes(2); // initial + historical backfill only

      // 7) Exact volatile-key hit with fast clock (+6m) must also clamp reportedAt to server now
      //    so the next run with a new volatile suffix still finds the same card (1 ID, 1 push).
      const tExactBase = tSkewNow + 10_000;
      vi.setSystemTime(tExactBase);
      const rVol1 = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-vol',
          sessionName: 'deck_vol_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '深圳链路抖动',
          summary: '首报',
          dedupKey: 'sz-flap-execution-aaa111111111',
          reportedAt: tExactBase,
        }),
      });
      expect(rVol1.status).toBe(201);
      const volId = ((await rVol1.json()) as { report: { id: string } }).report.id;
      expect(dispatchMock).toHaveBeenCalledTimes(3);

      vi.setSystemTime(tExactBase + 1000);
      const rVolSameFast = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-vol',
          sessionName: 'deck_vol_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '深圳链路抖动',
          summary: '同 key 快时钟更新',
          dedupKey: 'sz-flap-execution-aaa111111111',
          reportedAt: tExactBase + 6 * 60_000,
        }),
      });
      expect(rVolSameFast.status).toBe(200);
      const volRow = rows.find((r) => r.id === volId)!;
      expect(volRow.reported_at).toBe(tExactBase + 1000);

      vi.setSystemTime(tExactBase + 2000);
      const rVolNext = await app.request(WORK_REPORTS_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'srv-vol',
          sessionName: 'deck_vol_brain',
          sourceKind: 'cron_job',
          category: 'incident_alert',
          outcome: 'blocked',
          title: '深圳链路抖动',
          summary: '新 key 正常续报',
          dedupKey: 'sz-flap-execution-bbb222222222',
          reportedAt: tExactBase + 2000,
        }),
      });
      expect(rVolNext.status).toBe(200);
      expect(((await rVolNext.json()) as { report: { id: string } }).report.id).toBe(volId);
      expect(volRow.summary).toBe('新 key 正常续报');
      expect(dispatchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
