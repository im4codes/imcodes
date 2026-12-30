import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import type { CloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import {
  WORK_REPORTS_API_PATH,
  WORK_REPORTS_SUBPATH,
  WORK_REPORT_ERRORS,
  WORK_REPORT_LIMITS,
  buildDigestReportDedupKey,
  formatWorkReportsMarkdown,
  makeHistoricalServerFilterKey,
  sanitizeWorkReportExportFilename,
  type WorkReportRecord,
} from '../../shared/work-reports.js';
import { matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

const listWorkReportsMock = vi.fn();
const listWorkReportsForExportMock = vi.fn();
const getWorkReportMock = vi.fn();
const createOrUpsertWorkReportMock = vi.fn();
const updateWorkReportMock = vi.fn();
const batchMarkWorkReportsReadMock = vi.fn();
const deleteWorkReportMock = vi.fn();
const resolveDaemonCallerAuthorityMock = vi.fn();
const resolveServerRoleMock = vi.fn();
const authorizeTimelineSessionMock = vi.fn();
const resolveEnterpriseWorkReportExtraAccessMock = vi.fn();
const generateWorkReportDigestMock = vi.fn();
const exportWorkReportsToCloudDocMock = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-a');
    c.set('role', 'member');
    await next();
  },
  resolveServerRole: (...args: unknown[]) => resolveServerRoleMock(...args),
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: (...args: unknown[]) => resolveDaemonCallerAuthorityMock(...args),
  daemonScopeFailure: (c: { json: (body: unknown, status: number) => Response }, res: { error: string; reason: string; status: number }) => (
    c.json({ error: res.error, reason: res.reason }, res.status)
  ),
}));

vi.mock('../src/routes/timeline-session-access.js', () => ({
  authorizeTimelineSession: (...args: unknown[]) => authorizeTimelineSessionMock(...args),
}));

vi.mock('../src/enterprise-host.js', () => ({
  resolveEnterpriseWorkReportExtraAccess: (...args: unknown[]) => resolveEnterpriseWorkReportExtraAccessMock(...args),
}));

vi.mock('../src/db/work-reports.js', () => ({
  listWorkReports: (...args: unknown[]) => listWorkReportsMock(...args),
  listWorkReportsForExport: (...args: unknown[]) => listWorkReportsForExportMock(...args),
  getWorkReport: (...args: unknown[]) => getWorkReportMock(...args),
  createOrUpsertWorkReport: (...args: unknown[]) => createOrUpsertWorkReportMock(...args),
  updateWorkReport: (...args: unknown[]) => updateWorkReportMock(...args),
  batchMarkWorkReportsRead: (...args: unknown[]) => batchMarkWorkReportsReadMock(...args),
  deleteWorkReport: (...args: unknown[]) => deleteWorkReportMock(...args),
}));

vi.mock('../src/work-reports/digest.js', () => ({
  generateWorkReportDigest: (...args: unknown[]) => generateWorkReportDigestMock(...args),
  exportWorkReportsToCloudDoc: (...args: unknown[]) => exportWorkReportsToCloudDocMock(...args),
}));

import { createWorkReportsRoutes } from '../src/routes/work-reports.js';

function sampleReport(overrides: Partial<WorkReportRecord> = {}): WorkReportRecord {
  return {
    id: 'wr_1',
    userId: 'user-a',
    ownerUserId: 'user-a',
    accessRole: 'owner',
    serverId: 'srv-1',
    serverName: 'AlphaBox',
    sessionName: 'deck_proj_brain',
    sessionLabel: 'Brain',
    projectName: 'proj',
    projectDir: '/tmp/proj',
    sourceKind: 'mcp',
    sourceRef: null,
    subjectKind: 'issue',
    subjectId: 'ISS-42',
    category: 'task_result',
    outcome: 'success',
    title: 'Shipped Work Reports API',
    summary: 'All routes mounted cleanly.',
    structuredBody: {
      metrics: [{ label: 'Tests', value: '42', tone: 'positive' }],
      highlights: ['MVCC consistent reads'],
    },
    deliverableIds: [],
    linkedDeliverables: [],
    tags: ['backend', 'api'],
    dedupKey: null,
    reviewStatus: 'unread',
    starred: false,
    starredAt: null,
    userNote: '',
    reportedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeApp() {
  const storage = {
    write: vi.fn(),
    read: vi.fn(),
    exists: vi.fn(),
    delete: vi.fn(),
  } as unknown as CloudDocStorage;
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.route('/api', createWorkReportsRoutes(storage));
  const env = { DB: {} } as unknown as Env;
  return { app, env };
}

describe('work-reports HTTP routes & shared helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveDaemonCallerAuthorityMock.mockResolvedValue({
      ok: true,
      kind: 'interactive_user',
      actorUserId: 'user-a',
    });
    resolveServerRoleMock.mockResolvedValue('owner');
    authorizeTimelineSessionMock.mockResolvedValue({ ok: true });
    resolveEnterpriseWorkReportExtraAccessMock.mockResolvedValue([]);
  });

  it('forwards list query facets including neutral scope, groupId, ownerUserId, subjectKind, subjectId', async () => {
    listWorkReportsMock.mockResolvedValue({
      items: [sampleReport()],
      total: 1,
      page: 2,
      pageSize: 10,
      counts: {
        total: 1,
        unread: 1,
        needsDecision: 0,
        todayDone: 1,
        failedOrAttention: 0,
        starred: 0,
        byCategory: { task_result: 1, cron_report: 0, publish_report: 0, incident_alert: 0, decision_request: 0, digest: 0 },
        byProject: [{ projectName: 'proj', count: 1 }],
      },
      groups: [],
    });
    const extra = [{ ownerUserId: 'user-b', groupId: 'grp-1', groupName: 'Team A', role: 'viewer' as const }];
    resolveEnterpriseWorkReportExtraAccessMock.mockResolvedValue(extra);

    const { app, env } = makeApp();
    const res = await app.request(
      `/api${WORK_REPORTS_SUBPATH}?scope=group&groupId=grp-1&ownerUserId=user-b&subjectKind=issue&subjectId=ISS-42&category=task_result&outcome=success&needsDecisionOnly=true&q=Shipped&page=2&pageSize=10`,
      { method: 'GET' },
      env,
    );
    expect(res.status).toBe(200);
    expect(listWorkReportsMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({
      userId: 'user-a',
      scope: 'group',
      groupId: 'grp-1',
      ownerUserId: 'user-b',
      subjectKind: 'issue',
      subjectId: 'ISS-42',
      category: 'task_result',
      outcome: 'success',
      needsDecisionOnly: true,
      q: 'Shipped',
      page: 2,
      pageSize: 10,
      extraAccess: extra,
    }));
  });

  it('rejects invalid list params, keeps POST server role check, allows enterprise report-scoped server filtering without machine role, and supports historical keys', async () => {
    const { app, env } = makeApp();
    const badScope = await app.request(`/api${WORK_REPORTS_SUBPATH}?scope=invalid`, {}, env);
    expect(badScope.status).toBe(400);

    const badPage = await app.request(`/api${WORK_REPORTS_SUBPATH}?pageSize=${WORK_REPORT_LIMITS.MAX_PAGE_SIZE + 1}`, {}, env);
    expect(badPage.status).toBe(400);

    const badHistorical = await app.request(
      `/api${WORK_REPORTS_SUBPATH}?serverId=${encodeURIComponent(makeHistoricalServerFilterKey('x'.repeat(WORK_REPORT_LIMITS.MAX_SERVER_NAME_CHARS + 1)))}`,
      {},
      env,
    );
    expect(badHistorical.status).toBe(400);

    // Interactive write (POST /) still requires machine role for serverId binding.
    resolveServerRoleMock.mockResolvedValueOnce('none');
    const postForbidden = await app.request(`/api${WORK_REPORTS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unauthorized bind', serverId: 'srv-other' }),
    }, env);
    expect(postForbidden.status).toBe(403);

    // Enterprise oversight viewer with report extraAccess but NO machine role can list, export, cloud-doc export, and digest by teammate server.
    const extra = [{ ownerUserId: 'user-b', groupId: 'grp-1', groupName: 'Team A', role: 'viewer' as const }];
    resolveEnterpriseWorkReportExtraAccessMock.mockResolvedValue(extra);
    resolveServerRoleMock.mockResolvedValue('none');
    listWorkReportsMock.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, counts: {}, groups: [] });
    listWorkReportsForExportMock.mockResolvedValue([]);
    exportWorkReportsToCloudDocMock.mockResolvedValue({
      status: 'ok',
      result: { docId: 'cdoc_1', name: 'out.md', mimeType: 'text/markdown', sizeBytes: 10, reportCount: 0 },
    });
    generateWorkReportDigestMock.mockResolvedValue({
      status: 'ok',
      report: sampleReport({ serverId: null }),
      created: true,
      sourceCount: 0,
    });

    const listRes = await app.request(`/api${WORK_REPORTS_SUBPATH}?scope=group&groupId=grp-1&serverId=srv-team`, {}, env);
    expect(listRes.status).toBe(200);
    expect(listWorkReportsMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({
      scope: 'group',
      groupId: 'grp-1',
      serverId: 'srv-team',
      extraAccess: extra,
    }));

    const exportRes = await app.request(`/api${WORK_REPORTS_SUBPATH}/export?scope=group&groupId=grp-1&serverId=srv-team&doneOnly=true`, {}, env);
    expect(exportRes.status).toBe(200);
    expect(listWorkReportsForExportMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({
      filter: expect.objectContaining({ scope: 'group', groupId: 'grp-1', serverId: 'srv-team', doneOnly: true }),
      extraAccess: extra,
    }));

    const badDoneOnly = await app.request(`/api${WORK_REPORTS_SUBPATH}/export?doneOnly=maybe`, {}, env);
    expect(badDoneOnly.status).toBe(400);

    const cloudDocRes = await app.request(`/api${WORK_REPORTS_SUBPATH}/export-cloud-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter: { scope: 'group', groupId: 'grp-1', serverId: 'srv-team', doneOnly: true } }),
    }, env);
    expect(cloudDocRes.status).toBe(201);
    expect(exportWorkReportsToCloudDocMock).toHaveBeenCalledWith(env.DB, expect.anything(), expect.objectContaining({
      input: expect.objectContaining({ filter: expect.objectContaining({ scope: 'group', groupId: 'grp-1', serverId: 'srv-team', doneOnly: true }) }),
      extraAccess: extra,
    }));

    const digestRes = await app.request(`/api${WORK_REPORTS_SUBPATH}/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: 'daily', scope: 'group', groupId: 'grp-1', serverId: 'srv-team' }),
    }, env);
    expect(digestRes.status).toBe(201);
    expect(generateWorkReportDigestMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({
      input: expect.objectContaining({ scope: 'group', groupId: 'grp-1', serverId: 'srv-team' }),
      extraAccess: extra,
      bindServerId: false,
    }));

    const histKey = makeHistoricalServerFilterKey('Retired Box');
    const histRes = await app.request(`/api${WORK_REPORTS_SUBPATH}?serverId=${encodeURIComponent(histKey)}`, {}, env);
    expect(histRes.status).toBe(200);
    expect(listWorkReportsMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({ serverId: histKey }));
  });

  it('enforces participant daemon restrictions on POST and skips plugin extraAccess on reads', async () => {
    resolveDaemonCallerAuthorityMock.mockResolvedValue({
      ok: true,
      kind: 'participant_daemon',
      actorUserId: 'user-owner',
      sourceServerId: 'srv-1',
      claims: { shareTarget: { kind: 'session' }, sessionName: 'deck_a_brain' },
    });

    const { app, env } = makeApp();
    // Spoofed serverId must fail 403
    const spoofServer = await app.request(`/api${WORK_REPORTS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Report', serverId: 'srv-2', sessionName: 'deck_a_brain' }),
    }, env);
    expect(spoofServer.status).toBe(403);

    // Spoofed sessionName must fail 403
    const spoofSess = await app.request(`/api${WORK_REPORTS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Report', serverId: 'srv-1', sessionName: 'deck_other_brain' }),
    }, env);
    expect(spoofSess.status).toBe(403);

    // Reads must NOT pull plugin extraAccess for participant daemons
    listWorkReportsMock.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20, counts: {}, groups: [] });
    await app.request(`/api${WORK_REPORTS_SUBPATH}`, {}, env);
    expect(resolveEnterpriseWorkReportExtraAccessMock).not.toHaveBeenCalled();

    // Participant daemon cannot filter by another server or historical server key.
    const daemonOtherSrv = await app.request(`/api${WORK_REPORTS_SUBPATH}?serverId=srv-2`, {}, env);
    expect(daemonOtherSrv.status).toBe(403);
    const daemonHistSrv = await app.request(
      `/api${WORK_REPORTS_SUBPATH}?serverId=${encodeURIComponent(makeHistoricalServerFilterKey('Old Box'))}`,
      {},
      env,
    );
    expect(daemonHistSrv.status).toBe(403);
    const daemonBatchHist = await app.request(`/api${WORK_REPORTS_SUBPATH}/batch-read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filter: { serverId: makeHistoricalServerFilterKey('Old Box') } }),
    }, env);
    expect(daemonBatchHist.status).toBe(403);

    // Digest and CloudDoc export reject participant daemons
    const digestRes = await app.request(`/api${WORK_REPORTS_SUBPATH}/digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: 'daily' }),
    }, env);
    expect(digestRes.status).toBe(403);

    const exportRes = await app.request(`/api${WORK_REPORTS_SUBPATH}/export-cloud-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }, env);
    expect(exportRes.status).toBe(403);
  });

  it('maps cross-tenant deliverableIds errors and viewer PATCH/DELETE 403 accurately', async () => {
    const { app, env } = makeApp();
    createOrUpsertWorkReportMock.mockResolvedValueOnce({ status: 'deliverable_forbidden' });
    const delForbidden = await app.request(`/api${WORK_REPORTS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bad del link', deliverableIds: ['del-other'] }),
    }, env);
    expect(delForbidden.status).toBe(403);
    expect(await delForbidden.json()).toEqual({ error: WORK_REPORT_ERRORS.DELIVERABLE_FORBIDDEN });

    updateWorkReportMock.mockResolvedValueOnce({ status: 'forbidden' });
    const patchForbidden = await app.request(`/api${WORK_REPORTS_SUBPATH}/wr_b`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userNote: 'nope' }),
    }, env);
    expect(patchForbidden.status).toBe(403);

    deleteWorkReportMock.mockResolvedValueOnce('forbidden');
    const delReportForbidden = await app.request(`/api${WORK_REPORTS_SUBPATH}/wr_b`, {
      method: 'DELETE',
    }, env);
    expect(delReportForbidden.status).toBe(403);
  });

  it('exports Markdown with sanitized Content-Disposition filename and renders structured sections', async () => {
    listWorkReportsForExportMock.mockResolvedValue([sampleReport()]);
    const { app, env } = makeApp();
    const res = await app.request(
      `/api${WORK_REPORTS_SUBPATH}/export?format=markdown&filename=${encodeURIComponent('../../evil"\r\nreport')}`,
      {},
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const disposition = res.headers.get('content-disposition') ?? '';
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain('.md"');
    const body = await res.text();
    expect(body).toContain('## Shipped Work Reports API');
    expect(body).toContain('MVCC consistent reads');

    // Pure helper unit assertions
    expect(sanitizeWorkReportExportFilename('a/b:c*?"\r\n')).toBe('a-b-c.md');
    expect(formatWorkReportsMarkdown([])).toContain('No work reports matched');
  });

  it('rejects NUL / invalid payload inputs cleanly', async () => {
    const { app, env } = makeApp();
    const nulRes = await app.request(`/api${WORK_REPORTS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'bad\u0000title' }),
    }, env);
    expect(nulRes.status).toBe(400);

    const noTitle = await app.request(`/api${WORK_REPORTS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: 'missing title without dedupKey' }),
    }, env);
    expect(noTitle.status).toBe(400);
  });

  it('registers minimal FULL daemon routes in DAEMON_TOKEN_ROUTES and denies non-FULL roles and privileged subpaths', () => {
    expect(matchDaemonTokenRoute('GET', WORK_REPORTS_API_PATH, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('GET', `${WORK_REPORTS_API_PATH}/wr_1`, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('POST', WORK_REPORTS_API_PATH, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('PATCH', `${WORK_REPORTS_API_PATH}/wr_1`, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('DELETE', `${WORK_REPORTS_API_PATH}/wr_1`, NODE_ROLE.FULL)).toBeDefined();

    expect(matchDaemonTokenRoute('POST', `${WORK_REPORTS_API_PATH}/digest`, NODE_ROLE.FULL)).toBeUndefined();
    expect(matchDaemonTokenRoute('POST', `${WORK_REPORTS_API_PATH}/export-cloud-doc`, NODE_ROLE.FULL)).toBeUndefined();
    expect(matchDaemonTokenRoute('POST', `${WORK_REPORTS_API_PATH}/batch-read`, NODE_ROLE.FULL)).toBeUndefined();

    expect(matchDaemonTokenRoute('GET', WORK_REPORTS_API_PATH, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('POST', WORK_REPORTS_API_PATH, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('DELETE', `${WORK_REPORTS_API_PATH}/wr_1`, NODE_ROLE.CONTROLLED)).toBeUndefined();
  });

  it('returns 0 immediately for batch-read with explicit empty ids array and avoids mutating rows', async () => {
    const { app, env } = makeApp();
    const res = await app.request(`/api${WORK_REPORTS_SUBPATH}/batch-read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [] }),
    }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updatedCount: 0 });
    expect(batchMarkWorkReportsReadMock).not.toHaveBeenCalled();
  });

  it('produces collision-free digest dedup keys for custom timestamps, named scope fields, and long values', () => {
    expect(buildDigestReportDedupKey('custom', 1000, 2000)).not.toBe(
      buildDigestReportDedupKey('custom', 3000, 4000),
    );
    expect(buildDigestReportDedupKey('daily', 1000, 86_400_000, { serverId: 'same' })).not.toBe(
      buildDigestReportDedupKey('daily', 1000, 86_400_000, { projectName: 'same' }),
    );
    const longA = `${'a'.repeat(300)}_1`;
    const longB = `${'a'.repeat(300)}_2`;
    const kA = buildDigestReportDedupKey('daily', 1000, 86_400_000, { projectName: longA });
    const kB = buildDigestReportDedupKey('daily', 1000, 86_400_000, { projectName: longB });
    expect(kA.length).toBeLessThanOrEqual(WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS);
    expect(kB.length).toBeLessThanOrEqual(WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS);
    expect(kA).not.toBe(kB);
  });
});
