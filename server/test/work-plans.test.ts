import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import { matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  WORK_PLANS_API_PATH,
  WORK_PLANS_SUBPATH,
  WORK_PLAN_ERRORS,
  WORK_PLAN_MCP_TOOLS,
  WORK_PLAN_SUBJECT_KIND,
  buildWorkPlanExecutionPrompt,
  type WorkPlanRecord,
} from '../../shared/work-plans.js';
import { WORK_REPORT_MCP_TOOLS } from '../../shared/work-reports.js';

const listWorkPlansMock = vi.fn();
const getWorkPlanAccessResultMock = vi.fn();
const createOrUpsertWorkPlanMock = vi.fn();
const updateWorkPlanMock = vi.fn();
const markWorkPlanExecutedMock = vi.fn();
const deleteWorkPlanMock = vi.fn();
const resolveDaemonCallerAuthorityMock = vi.fn();
const resolveServerRoleMock = vi.fn();
const authorizeTimelineSessionMock = vi.fn();
const resolveEnterpriseWorkReportExtraAccessMock = vi.fn();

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

vi.mock('../src/db/work-plans.js', () => ({
  listWorkPlans: (...args: unknown[]) => listWorkPlansMock(...args),
  getWorkPlanAccessResult: (...args: unknown[]) => getWorkPlanAccessResultMock(...args),
  createOrUpsertWorkPlan: (...args: unknown[]) => createOrUpsertWorkPlanMock(...args),
  updateWorkPlan: (...args: unknown[]) => updateWorkPlanMock(...args),
  markWorkPlanExecuted: (...args: unknown[]) => markWorkPlanExecutedMock(...args),
  deleteWorkPlan: (...args: unknown[]) => deleteWorkPlanMock(...args),
}));

import { workPlansRoutes } from '../src/routes/work-plans.js';

function samplePlan(overrides: Partial<WorkPlanRecord> = {}): WorkPlanRecord {
  return {
    id: 'wp_1',
    userId: 'user-a',
    ownerUserId: 'user-a',
    accessRole: 'owner',
    serverId: 'srv-1',
    serverName: 'AlphaBox',
    sessionName: 'deck_proj_brain',
    sessionLabel: 'Brain',
    projectName: 'proj',
    projectDir: '/tmp/proj',
    title: 'Launch v2',
    goal: 'Ship backend and verify live',
    cadence: 'one_shot',
    status: 'active',
    steps: [
      { id: 's1', title: 'Write migration', status: 'done' },
      { id: 's2', title: 'Deploy API', status: 'in_progress', detail: 'Roll out canary first' },
    ],
    stepCounts: { total: 2, pending: 0, inProgress: 1, done: 1, blocked: 0, skipped: 0 },
    deliverableIds: [],
    linkedDeliverables: [],
    tags: ['release'],
    subjectKind: null,
    subjectId: null,
    dedupKey: null,
    starred: false,
    starredAt: null,
    userNote: '',
    feedbackSummary: {
      reportCount: 1,
      latestReportId: 'wr_1',
      latestReportTitle: 'Canary healthy',
      latestReportOutcome: 'success',
      latestReportedAt: 1_700_000_000_000,
      blockedReportCount: 0,
    },
    executedAt: 1_700_000_000_000,
    completedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeApp() {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.route('/api', workPlansRoutes);
  const env = { DB: {} } as unknown as Env;
  return { app, env };
}

describe('work-plans HTTP routes, daemon allowlist, and execution prompt helper', () => {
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

  it('registers minimal FULL daemon routes in DAEMON_TOKEN_ROUTES and denies non-FULL roles', () => {
    expect(matchDaemonTokenRoute('GET', WORK_PLANS_API_PATH, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('GET', `${WORK_PLANS_API_PATH}/wp_1`, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('POST', WORK_PLANS_API_PATH, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('PATCH', `${WORK_PLANS_API_PATH}/wp_1`, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('DELETE', `${WORK_PLANS_API_PATH}/wp_1`, NODE_ROLE.FULL)).toBeDefined();

    expect(matchDaemonTokenRoute('POST', `${WORK_PLANS_API_PATH}/wp_1/mark-executed`, NODE_ROLE.FULL)).toBeUndefined();
    expect(matchDaemonTokenRoute('GET', WORK_PLANS_API_PATH, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('POST', WORK_PLANS_API_PATH, NODE_ROLE.CONTROLLED)).toBeUndefined();
  });

  it('forwards list query facets and skips plugin extraAccess for participant daemons', async () => {
    const extra = [{ ownerUserId: 'user-b', groupId: 'grp-1', groupName: 'Team A', role: 'viewer' as const }];
    resolveEnterpriseWorkReportExtraAccessMock.mockResolvedValue(extra);
    listWorkPlansMock.mockResolvedValue({
      items: [samplePlan()],
      total: 1,
      page: 1,
      pageSize: 20,
      counts: { total: 1, draft: 0, proposed: 0, active: 1, paused: 0, completed: 0, cancelled: 0, starred: 0, byProject: [] },
      groups: [],
    });

    const { app, env } = makeApp();
    const res = await app.request(
      `/api${WORK_PLANS_SUBPATH}?scope=group&groupId=grp-1&status=active&cadence=one_shot&q=Launch`,
      {},
      env,
    );
    expect(res.status).toBe(200);
    expect(listWorkPlansMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({
      userId: 'user-a',
      scope: 'group',
      groupId: 'grp-1',
      status: 'active',
      cadence: 'one_shot',
      q: 'Launch',
      extraAccess: extra,
    }));

    resolveDaemonCallerAuthorityMock.mockResolvedValueOnce({
      ok: true,
      kind: 'participant_daemon',
      actorUserId: 'user-owner',
      sourceServerId: 'srv-1',
      claims: { shareTarget: { kind: 'session' }, sessionName: 'deck_proj_brain' },
    });
    resolveEnterpriseWorkReportExtraAccessMock.mockClear();
    await app.request(`/api${WORK_PLANS_SUBPATH}`, {}, env);
    expect(resolveEnterpriseWorkReportExtraAccessMock).not.toHaveBeenCalled();
  });

  it('returns 403 for cross-tenant deliverableIds and read-only viewer mutations', async () => {
    const { app, env } = makeApp();
    createOrUpsertWorkPlanMock.mockResolvedValueOnce({ status: 'deliverable_forbidden' });
    const badDel = await app.request(`/api${WORK_PLANS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Steal', deliverableIds: ['del-other'] }),
    }, env);
    expect(badDel.status).toBe(403);
    expect(await badDel.json()).toEqual({ error: WORK_PLAN_ERRORS.DELIVERABLE_FORBIDDEN });

    updateWorkPlanMock.mockResolvedValueOnce({ status: 'forbidden' });
    expect((await app.request(`/api${WORK_PLANS_SUBPATH}/wp_b`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    }, env)).status).toBe(403);

    markWorkPlanExecutedMock.mockResolvedValueOnce({ status: 'forbidden' });
    expect((await app.request(`/api${WORK_PLANS_SUBPATH}/wp_b/mark-executed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepId: 's1' }),
    }, env)).status).toBe(403);

    deleteWorkPlanMock.mockResolvedValueOnce('forbidden');
    expect((await app.request(`/api${WORK_PLANS_SUBPATH}/wp_b`, { method: 'DELETE' }, env)).status).toBe(403);
  });

  it('builds closed-loop execution prompts instructing step updates and linked work reports', () => {
    const plan = samplePlan();
    const fullPrompt = buildWorkPlanExecutionPrompt(plan, { instruction: 'Double check logs' });
    expect(fullPrompt).toContain('Execute Work Plan: Launch v2 (id=wp_1, cadence=one_shot)');
    expect(fullPrompt).toContain('Double check logs');
    expect(fullPrompt).toContain(`subjectKind="${WORK_PLAN_SUBJECT_KIND}", subjectId="wp_1"`);
    expect(fullPrompt).toContain(`${WORK_PLAN_MCP_TOOLS.UPDATE}(planId="wp_1"`);
    expect(fullPrompt).toContain(`${WORK_REPORT_MCP_TOOLS.SUBMIT}(subjectKind="${WORK_PLAN_SUBJECT_KIND}", subjectId="wp_1"`);

    const stepPrompt = buildWorkPlanExecutionPrompt(plan, { stepId: 's2' });
    expect(stepPrompt).toContain('Focus Step [s2] (in_progress): Deploy API');
    expect(stepPrompt).toContain('Roll out canary first');
  });

  it('passes participant restrictions to GET /:id before loading detail and returns 403 on forbidden', async () => {
    const { app, env } = makeApp();
    resolveDaemonCallerAuthorityMock.mockResolvedValueOnce({
      ok: true,
      kind: 'participant_daemon',
      actorUserId: 'user-owner',
      sourceServerId: 'srv-1',
      claims: { shareTarget: { kind: 'session' }, sessionName: 'deck_proj_a' },
    });
    getWorkPlanAccessResultMock.mockResolvedValueOnce({ status: 'forbidden' });

    const forbiddenRes = await app.request(`/api${WORK_PLANS_SUBPATH}/wp_other`, {}, env);
    expect(forbiddenRes.status).toBe(403);
    expect(getWorkPlanAccessResultMock).toHaveBeenCalledWith(env.DB, expect.objectContaining({
      id: 'wp_other',
      userId: 'user-owner',
      restrictServerId: 'srv-1',
      restrictSessionName: 'deck_proj_a',
      extraAccess: [],
    }));
  });

  it('returns plan and executionPrompt on mark-executed, accepts empty body, and rejects malformed non-empty JSON', async () => {
    const plan = samplePlan();
    const executionPrompt = buildWorkPlanExecutionPrompt(plan, { stepId: 's2' });
    markWorkPlanExecutedMock.mockResolvedValueOnce({ status: 'ok', plan, executionPrompt });

    const { app, env } = makeApp();
    const res = await app.request(`/api${WORK_PLANS_SUBPATH}/wp_1/mark-executed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepId: 's2' }),
    }, env);
    expect(res.status).toBe(200);
    const json = await res.json() as { plan: WorkPlanRecord; executionPrompt: string };
    expect(json.plan.id).toBe('wp_1');
    expect(json.executionPrompt).toContain('Focus Step [s2]');

    // Empty body activates the whole plan normally
    markWorkPlanExecutedMock.mockResolvedValueOnce({ status: 'ok', plan, executionPrompt: 'full' });
    const emptyRes = await app.request(`/api${WORK_PLANS_SUBPATH}/wp_1/mark-executed`, {
      method: 'POST',
    }, env);
    expect(emptyRes.status).toBe(200);
    expect(markWorkPlanExecutedMock).toHaveBeenLastCalledWith(env.DB, expect.objectContaining({
      id: 'wp_1',
      input: {},
    }));

    // Corrupted / truncated / non-object JSON MUST return 400 and NEVER call markWorkPlanExecuted
    const callsBeforeBadJson = markWorkPlanExecutedMock.mock.calls.length;
    for (const badBody of ['{"stepId":"s2"', '[]', 'null', '123', '"str"']) {
      const badRes = await app.request(`/api${WORK_PLANS_SUBPATH}/wp_1/mark-executed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: badBody,
      }, env);
      expect(badRes.status).toBe(400);
    }
    expect(markWorkPlanExecutedMock).toHaveBeenCalledTimes(callsBeforeBadJson);

    expect((await app.request(`/api${WORK_PLANS_SUBPATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'bad\u0000title' }),
    }, env)).status).toBe(400);
    expect((await app.request(`/api${WORK_PLANS_SUBPATH}?status=bogus`, {}, env)).status).toBe(400);
  });
});
