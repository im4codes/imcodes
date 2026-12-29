/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  WORK_PLANS_API_PATH,
  WORK_PLAN_CADENCES,
  WORK_PLAN_STATUSES,
  WORK_PLAN_STEP_STATUSES,
  WORK_PLAN_SUBJECT_KIND,
  type WorkPlanCounts,
  type WorkPlanDetailResponse,
  type WorkPlanListResponse,
  type WorkPlanRecord,
} from '@shared/work-plans.js';
import {
  WORK_REPORTS_API_PATH,
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_REVIEW_STATUSES,
  WORK_REPORT_SOURCE_KINDS,
  emptyWorkReportCategoryCounts,
  type WorkReportListResponse,
  type WorkReportRecord,
} from '@shared/work-reports.js';
import enLocale from '../src/i18n/locales/en.json';
import zhCNLocale from '../src/i18n/locales/zh-CN.json';
import zhTWLocale from '../src/i18n/locales/zh-TW.json';
import esLocale from '../src/i18n/locales/es.json';
import ruLocale from '../src/i18n/locales/ru.json';
import jaLocale from '../src/i18n/locales/ja.json';
import koLocale from '../src/i18n/locales/ko.json';

function lookupEnKey(key: string, opts?: Record<string, unknown>): string {
  const parts = key.split('.');
  let cur: unknown = enLocale;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
    }
  }
  if (typeof cur !== 'string') return key;
  return cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? `{{${k}}}`));
}

const stableMockT = (key: string, opts?: string | Record<string, unknown>) =>
  typeof opts === 'string' ? lookupEnKey(key, { defaultValue: opts }) : lookupEnKey(key, opts);
const stableMockI18n = { language: 'en', resolvedLanguage: 'en' };
const stableUseTranslationResult = { t: stableMockT, i18n: stableMockI18n };

vi.mock('react-i18next', () => ({
  useTranslation: () => stableUseTranslationResult,
}));

import {
  WORK_PLAN_DETAIL_POLL_MS,
} from '../src/components/WorkPlansView.js';
import {
  WorkPlanScanDriftError,
  listDraftAndPausedWorkPlans,
  listWorkPlansInDateRange,
} from '../src/api/work-plans.js';
import { encodeWorkPlanTarget } from '../src/api/work-plans.js';
import { WorkReportsView } from '../src/components/WorkReportsView.js';
import { configureApiKey } from '../src/api.js';
import { clearWorkReportsStore, setWorkReportsAuthScope } from '../src/work-reports-store.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makePlanCounts(overrides: Partial<WorkPlanCounts> = {}): WorkPlanCounts {
  return {
    total: 3,
    draft: 1,
    proposed: 2,
    active: 1,
    paused: 1,
    completed: 1,
    cancelled: 0,
    starred: 1,
    byProject: [{ projectName: 'Alpha', count: 2 }, { projectName: 'Beta', count: 1 }],
    ...overrides,
  };
}

function makePlan(overrides: Partial<WorkPlanRecord> = {}): WorkPlanRecord {
  const now = Date.now();
  return {
    id: 'wp_1',
    userId: 'u1',
    ownerUserId: 'u1',
    ownerDisplayName: 'Alice',
    accessRole: WORK_REPORT_ACCESS_ROLES.OWNER,
    groupId: null,
    groupName: null,
    serverId: 'srv-1',
    serverName: 'Server One',
    sessionName: 'deck_alpha_brain',
    sessionLabel: 'Alpha Brain',
    projectName: 'Alpha',
    projectDir: '/work/alpha',
    title: 'Ship backup automation',
    goal: 'Automate nightly DB snapshots and verify restore drills.',
    cadence: WORK_PLAN_CADENCES.RECURRING,
    status: WORK_PLAN_STATUSES.PROPOSED,
    steps: [
      { id: 'step-1', title: 'Write backup cron', detail: 'Run at 03:00 UTC', status: WORK_PLAN_STEP_STATUSES.PENDING },
      { id: 'step-2', title: 'Verify restore drill', status: WORK_PLAN_STEP_STATUSES.DONE },
    ],
    stepCounts: { total: 2, pending: 1, inProgress: 0, done: 1, blocked: 0, skipped: 0 },
    deliverableIds: [],
    linkedDeliverables: [],
    tags: ['ops', 'backup'],
    subjectKind: null,
    subjectId: null,
    dedupKey: null,
    starred: false,
    starredAt: null,
    userNote: '',
    feedbackSummary: {
      reportCount: 1,
      latestReportId: 'wr_fb_1',
      latestReportTitle: 'Dry-run backup passed',
      latestReportOutcome: WORK_REPORT_OUTCOMES.SUCCESS,
      latestReportedAt: now - 30_000,
      blockedReportCount: 0,
    },
    executedAt: null,
    completedAt: null,
    createdAt: now - 120_000,
    updatedAt: now - 30_000,
    ...overrides,
  };
}

function makeReport(overrides: Partial<WorkReportRecord> = {}): WorkReportRecord {
  const now = Date.now();
  return {
    id: 'wr_fb_1',
    userId: 'u1',
    ownerUserId: 'u1',
    ownerDisplayName: 'Alice',
    accessRole: WORK_REPORT_ACCESS_ROLES.OWNER,
    groupId: null,
    groupName: null,
    serverId: 'srv-1',
    serverName: 'Server One',
    sessionName: 'deck_alpha_brain',
    sessionLabel: 'Alpha Brain',
    projectName: 'Alpha',
    projectDir: '/work/alpha',
    sourceKind: WORK_REPORT_SOURCE_KINDS.TASK_PAIR,
    sourceRef: null,
    subjectKind: WORK_PLAN_SUBJECT_KIND,
    subjectId: 'wp_1',
    category: WORK_REPORT_CATEGORIES.TASK_RESULT,
    outcome: WORK_REPORT_OUTCOMES.SUCCESS,
    title: 'Dry-run backup passed',
    summary: 'Snapshot completed in 18s and restored cleanly.',
    structuredBody: {
      metrics: [{ label: 'Duration', value: '18s', tone: 'positive' }],
      highlights: ['Restore checksum matched'],
    },
    deliverableIds: [],
    linkedDeliverables: [],
    tags: ['backup'],
    dedupKey: null,
    reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
    starred: false,
    starredAt: null,
    userNote: '',
    reportedAt: now - 30_000,
    createdAt: now - 30_000,
    updatedAt: now - 30_000,
    ...overrides,
  };
}

function makeReportListResponse(items: WorkReportRecord[]): WorkReportListResponse {
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 20,
    counts: {
      total: items.length,
      unread: items.length,
      needsDecision: 0,
      todayDone: items.length,
      failedOrAttention: 0,
      starred: 0,
      byCategory: emptyWorkReportCategoryCounts(),
      byProject: [{ projectName: 'Alpha', count: items.length }],
    },
    groups: [],
  };
}

function makePlanListResponse(
  items: WorkPlanRecord[],
  overrides: Partial<WorkPlanListResponse> = {},
): WorkPlanListResponse {
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 20,
    counts: makePlanCounts(),
    groups: [],
    ...overrides,
  };
}

describe('WorkPlans closed-loop UI', () => {
  beforeEach(() => {
    clearWorkReportsStore();
    setWorkReportsAuthScope({ userId: 'u1', baseUrl: 'http://localhost' });
    configureApiKey('test-key');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    configureApiKey(null);
  });

  it('switches between Reports and Plans tabs, shows pending badge, and filters merged draft+paused KPI', async () => {
    const requestedUrls: string[] = [];
    const proposedPlan = makePlan({ id: 'wp_1', status: WORK_PLAN_STATUSES.PROPOSED });
    const draftPlan = makePlan({ id: 'wp_draft', title: 'Draft plan', status: WORK_PLAN_STATUSES.DRAFT, updatedAt: 100 });
    const pausedPlan = makePlan({ id: 'wp_paused', title: 'Paused plan', status: WORK_PLAN_STATUSES.PAUSED, updatedAt: 200 });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes(WORK_PLANS_API_PATH)) {
        if (url.includes('status=draft')) {
          return jsonResponse(makePlanListResponse([draftPlan], { total: 1 }));
        }
        if (url.includes('status=paused')) {
          return jsonResponse(makePlanListResponse([pausedPlan], { total: 1 }));
        }
        return jsonResponse(makePlanListResponse([proposedPlan], { counts: makePlanCounts({ proposed: 3 }) }));
      }
      if (url.includes(WORK_REPORTS_API_PATH)) {
        return jsonResponse(makeReportListResponse([makeReport()]));
      }
      return jsonResponse({});
    }));

    render(<WorkReportsView onClose={vi.fn()} />);

    // Pending proposed badge appears while still on Reports tab.
    await waitFor(() => {
      expect(screen.getByTestId('work-reports-tab-plans-badge').textContent).toBe('3');
    });

    // Switch to Plans tab.
    fireEvent.click(screen.getByTestId('work-reports-tab-plans'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-card-wp_1')).toBeTruthy();
    });
    // Standalone users see no group-scope bar.
    expect(screen.queryByTestId('work-plans-scope-bar')).toBeNull();
    // Closed detail drawer uses aria-hidden=true.
    const drawer = screen.getByTestId('work-plan-detail-drawer');
    expect(drawer.getAttribute('aria-hidden')).toBe('true');
    expect(drawer.classList.contains('is-open')).toBe(false);

    // Clicking Draft/Paused KPI merges both status=draft and status=paused, sorted by updatedAt DESC.
    fireEvent.click(screen.getByTestId('work-plans-kpi-draftPaused'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-card-wp_paused')).toBeTruthy();
      expect(screen.getByTestId('work-plan-card-wp_draft')).toBeTruthy();
    });
    const listText = screen.getByTestId('work-plans-list').textContent ?? '';
    expect(listText.indexOf('Paused plan')).toBeLessThan(listText.indexOf('Draft plan'));
    expect(requestedUrls.some((u) => u.includes('status=draft'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('status=paused'))).toBe(true);
  });

  it('creates and edits a work plan via WorkPlanEditorModal with default target and step preservation', async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const createdPlan = makePlan({
      id: 'wp_new',
      title: 'Rollout monitoring',
      goal: 'Add alerts before release.',
      steps: [{ id: 'step-1', title: 'Add alert rule', detail: 'CPU > 80%', status: WORK_PLAN_STEP_STATUSES.PENDING }],
      stepCounts: { total: 1, pending: 1, inProgress: 0, done: 0, blocked: 0, skipped: 0 },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      requests.push({ url, method, body });

      if (url.includes(`${WORK_PLANS_API_PATH}/wp_new`) && method === 'PATCH') {
        return jsonResponse({ plan: { ...createdPlan, title: String(body?.title ?? createdPlan.title) } });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_new`) && method === 'GET') {
        return jsonResponse({ plan: createdPlan, feedbackReports: [] } satisfies WorkPlanDetailResponse);
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'POST') {
        return jsonResponse({ plan: createdPlan, created: true, updated: false }, 201);
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    const sessionOpt = {
      serverId: 'srv-9',
      serverName: 'Node 9',
      sessionName: 'deck_ops_brain',
      sessionLabel: 'Ops Brain',
      projectName: 'Ops',
    };

    render(
      <WorkReportsView
        onClose={vi.fn()}
        initialTab="plans"
        availableSessions={[sessionOpt]}
        defaultTarget={sessionOpt}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('work-plans-create-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('work-plans-create-btn'));
    const modal = screen.getByTestId('work-plan-editor-modal');
    expect(modal.classList.contains('is-open')).toBe(true);

    // Inline validation rejects empty title without POST.
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    expect(screen.getByTestId('work-plan-editor-error')).toBeTruthy();

    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Rollout monitoring' } });
    fireEvent.input(screen.getByTestId('work-plan-editor-goal'), { target: { value: 'Add alerts before release.' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-add-step'));
    fireEvent.input(screen.getByTestId('work-plan-editor-step-title-0'), { target: { value: 'Add alert rule' } });
    fireEvent.input(screen.getByTestId('work-plan-editor-step-detail-0'), { target: { value: 'CPU > 80%' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));

    await waitFor(() => {
      const postReq = requests.find((r) => r.method === 'POST' && r.url.includes(WORK_PLANS_API_PATH));
      expect(postReq).toBeTruthy();
      expect(postReq!.url).toContain('serverId=srv-9');
      expect(postReq!.body).toMatchObject({
        title: 'Rollout monitoring',
        serverId: 'srv-9',
        sessionName: 'deck_ops_brain',
        projectName: 'Ops',
        steps: [{ id: expect.stringMatching(/^step_/), title: 'Add alert rule', detail: 'CPU > 80%' }],
      });
    });

    // Newly created plan opens in detail drawer; edit ONLY title -> PATCH omits `steps` so concurrent progress is untouched.
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-drawer-edit')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-plan-drawer-edit'));
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Rollout monitoring v2' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));

    await waitFor(() => {
      const patchReq = requests.find((r) => r.method === 'PATCH' && r.url.includes('/wp_new'));
      expect(patchReq).toBeTruthy();
      expect(patchReq!.body).toEqual({ title: 'Rollout monitoring v2' });
    });
  });

  it('keeps step IDs stable on delete/insert/reorder and omits status/note to avoid overwriting concurrent progress', async () => {
    const plan = makePlan({
      id: 'wp_steps',
      steps: [
        { id: 'step-1', title: 'Old first done', status: WORK_PLAN_STEP_STATUSES.DONE, note: 'done note' },
        { id: 'step-2', title: 'Second step', detail: 'keep detail', status: WORK_PLAN_STEP_STATUSES.IN_PROGRESS, note: 'live note' },
      ],
      stepCounts: { total: 2, pending: 0, inProgress: 1, done: 1, blocked: 0, skipped: 0 },
    });
    const patches: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PATCH' && url.includes('/wp_steps')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patches.push(body);
        return jsonResponse({ plan });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_steps`)) {
        return jsonResponse({ plan, feedbackReports: [] } satisfies WorkPlanDetailResponse);
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    render(<WorkReportsView onClose={vi.fn()} initialTab="plans" />);
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_steps'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-edit'));

    // Delete completed `step-1`, add a new step, then move the new step to index 0 (ahead of `step-2`).
    fireEvent.click(screen.getByTestId('work-plan-editor-remove-step-0'));
    fireEvent.click(screen.getByTestId('work-plan-editor-add-step'));
    fireEvent.input(screen.getByTestId('work-plan-editor-step-title-1'), { target: { value: 'Brand new first step' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-move-up-1'));
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));

    await waitFor(() => {
      expect(patches.length).toBe(1);
    });
    const submittedSteps = patches[0].steps as Array<Record<string, unknown>>;
    expect(submittedSteps).toHaveLength(2);
    // New step MUST NOT reuse deleted `step-1` or hijack surviving `step-2`.
    expect(submittedSteps[0].id).not.toBe('step-1');
    expect(submittedSteps[0].id).not.toBe('step-2');
    expect(submittedSteps[0].title).toBe('Brand new first step');
    expect(submittedSteps[0].status).toBeUndefined();
    expect(submittedSteps[0].note).toBeUndefined();
    // Surviving step keeps `step-2` and omits `status`/`note` (and unchanged `detail`).
    expect(submittedSteps[1]).toEqual({ id: 'step-2', title: 'Second step' });

    // Drawer add step uses atomic `stepPatch` with a unique ID; remove omits `status`/`note`.
    fireEvent.input(screen.getByTestId('work-plan-add-step-title'), { target: { value: 'Drawer step' } });
    fireEvent.click(screen.getByTestId('work-plan-add-step-submit'));
    await waitFor(() => {
      expect(patches.length).toBe(2);
    });
    const addPatch = patches[1].stepPatch as Record<string, unknown>;
    expect(addPatch).toBeTruthy();
    expect(addPatch.stepId).not.toBe('step-1');
    expect(addPatch.stepId).not.toBe('step-2');
    expect(addPatch.title).toBe('Drawer step');
    expect(patches[1].steps).toBeUndefined();

    await waitFor(() => {
      expect((screen.getByTestId('work-plan-step-remove-step-1') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('work-plan-step-remove-step-1'));
    await waitFor(() => {
      expect(patches.length).toBe(3);
    });
    expect(patches[2].steps).toEqual([{ id: 'step-2', title: 'Second step', detail: 'keep detail' }]);
  });

  it('rebinds and unbinds target session while editing a plan via POST upsert', async () => {
    let currentPlan = makePlan({
      id: 'wp_bind',
      serverId: null,
      serverName: null,
      sessionName: null,
      sessionLabel: null,
      projectName: null,
    });
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      requests.push({ url, method, body });

      if (url.includes(WORK_PLANS_API_PATH) && method === 'POST' && !url.includes('/mark-executed')) {
        currentPlan = {
          ...currentPlan,
          serverId: (body?.serverId as string | null) ?? null,
          serverName: (body?.serverName as string | null) ?? null,
          sessionName: (body?.sessionName as string | null) ?? null,
          sessionLabel: (body?.sessionLabel as string | null) ?? null,
          projectName: (body?.projectName as string | null) ?? null,
        };
        return jsonResponse({ plan: currentPlan, created: false, updated: true });
      }
      if (url.includes('/mark-executed')) {
        return jsonResponse({ plan: { ...currentPlan, status: WORK_PLAN_STATUSES.ACTIVE }, executionPrompt: 'Run it' });
      }
      if (url.includes('/session/send')) {
        return jsonResponse({ ok: true });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_bind`)) {
        return jsonResponse({ plan: currentPlan, feedbackReports: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([currentPlan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    render(
      <WorkReportsView
        onClose={vi.fn()}
        initialTab="plans"
        availableSessions={[{
          serverId: 'srv-2',
          serverName: 'Server Two',
          sessionName: 'deck_beta_brain',
          sessionLabel: 'Beta Brain',
          projectName: 'Beta',
        }]}
      />,
    );

    fireEvent.click(await screen.findByTestId('work-plan-card-wp_bind'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-edit'));

    // Bind unbound plan to srv-2 / deck_beta_brain via shared AgentSessionPicker.
    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    fireEvent.click(await screen.findByTestId('work-plan-editor-picker-option-srv-2-deck_beta_brain'));
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));

    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-modal').getAttribute('aria-hidden')).toBe('true');
      const upsert = requests.find((r) => r.method === 'POST' && r.url.includes(WORK_PLANS_API_PATH) && !r.url.includes('mark-executed'));
      expect(upsert).toBeTruthy();
      expect(upsert!.url).toContain('serverId=srv-2');
      expect(upsert!.body).toMatchObject({
        planId: 'wp_bind',
        serverId: 'srv-2',
        sessionName: 'deck_beta_brain',
        projectName: 'Beta',
      });
    });

    // Closing drawer and clicking card quick-execute dispatches to the newly bound server!
    fireEvent.click(screen.getByTestId('work-plan-drawer-close'));
    fireEvent.click(await screen.findByTestId('work-plan-exec-btn-wp_bind'));
    await waitFor(() => {
      expect(requests.some((r) => r.url.includes('/api/server/srv-2/session/send'))).toBe(true);
    });

    // Re-open edit and explicitly unbind target via picker clear button.
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_bind'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-edit'));
    fireEvent.click(screen.getByTestId('work-plan-editor-target-clear'));
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));

    await waitFor(() => {
      const unbindReq = requests.filter((r) => r.method === 'POST' && r.url.includes(WORK_PLANS_API_PATH) && !r.url.includes('mark-executed')).pop();
      expect(unbindReq?.body).toMatchObject({
        planId: 'wp_bind',
        serverId: null,
        sessionName: null,
      });
    });
  });

  it('refreshes delayed feedback while preserving drafts and surfaces detail load errors with retry', async () => {
    const plan = makePlan({ id: 'wp_live' });
    const delayedReport = makeReport({ id: 'wr_delayed', subjectId: 'wp_live', title: 'Delayed MCP report' });
    let detailCall = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_live`)) {
        detailCall += 1;
        if (detailCall === 1) {
          return jsonResponse({ error: 'temporary_detail_error' }, 500);
        }
        if (detailCall === 2) {
          return jsonResponse({ plan, feedbackReports: [] } satisfies WorkPlanDetailResponse);
        }
        return jsonResponse({
          plan: {
            ...plan,
            feedbackSummary: { ...plan.feedbackSummary, reportCount: 2, latestReportTitle: 'Delayed MCP report' },
          },
          feedbackReports: [delayedReport],
        } satisfies WorkPlanDetailResponse);
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      render(<WorkReportsView onClose={vi.fn()} initialTab="plans" />);

      fireEvent.click(await screen.findByTestId('work-plan-card-wp_live'));
      // Even with fallbackPlan displayed, detail failure MUST surface error + retry (never fake empty).
      await waitFor(() => {
        expect(screen.getByTestId('work-plan-feedback-error')).toBeTruthy();
      });
      expect(screen.queryByTestId('work-plan-feedback-empty')).toBeNull();

      // User types local drafts before retrying / polling.
      fireEvent.input(screen.getByTestId('work-plan-note-input'), { target: { value: 'Unsaved note draft' } });
      fireEvent.input(screen.getByTestId('work-plan-execute-instruction'), { target: { value: 'Keep this instruction' } });

      fireEvent.click(screen.getByTestId('work-plan-feedback-retry'));
      await waitFor(() => {
        expect(screen.getByTestId('work-plan-feedback-empty')).toBeTruthy();
      });

      // Advance poll interval -> delayed MCP feedback appears while drafts stay intact!
      await act(async () => {
        vi.advanceTimersByTime(WORK_PLAN_DETAIL_POLL_MS);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(screen.getByTestId('work-plan-feedback-report-wr_delayed')).toBeTruthy();
      });
      expect((screen.getByTestId('work-plan-note-input') as HTMLTextAreaElement).value).toBe('Unsaved note draft');
      expect((screen.getByTestId('work-plan-execute-instruction') as HTMLInputElement).value).toBe('Keep this instruction');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores late detail GET after close, clears jump request across tab switches, and layers Escape', async () => {
    const plan = makePlan({ id: 'wp_race' });
    const fbReport = makeReport({ id: 'wr_nested', subjectKind: WORK_PLAN_SUBJECT_KIND, subjectId: 'wp_race' });
    let resolveLateGet!: (r: Response) => void;
    let firstDetail = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_race`)) {
        if (firstDetail) {
          firstDetail = false;
          return new Promise<Response>((resolve) => {
            resolveLateGet = resolve;
          });
        }
        return jsonResponse({ plan, feedbackReports: [fbReport] } satisfies WorkPlanDetailResponse);
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([fbReport]));
    }));

    render(<WorkReportsView onClose={vi.fn()} />);

    // Jump from report card -> Plans tab (triggers delayed GET).
    fireEvent.click(await screen.findByTestId('work-report-open-plan-wr_nested'));
    await waitFor(() => {
      expect(typeof resolveLateGet).toBe('function');
    });

    // Switch back to Reports and then back to Plans: old jump request MUST NOT replay!
    fireEvent.click(screen.getByTestId('work-reports-tab-reports'));
    fireEvent.click(screen.getByTestId('work-reports-tab-plans'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-card-wp_race')).toBeTruthy();
    });
    expect(screen.getByTestId('work-plan-detail-drawer').getAttribute('aria-hidden')).toBe('true');

    // Resolving the stale GET from before the tab switch MUST NOT reopen the drawer.
    await act(async () => {
      resolveLateGet(jsonResponse({ plan, feedbackReports: [fbReport] } satisfies WorkPlanDetailResponse));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('work-plan-detail-drawer').getAttribute('aria-hidden')).toBe('true');

    // Nested Escape: open plan -> open linked report drawer -> Escape closes ONLY report drawer first.
    fireEvent.click(screen.getByTestId('work-plan-card-wp_race'));
    fireEvent.click(await screen.findByTestId('work-plan-feedback-report-wr_nested'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-detail-drawer').classList.contains('is-open')).toBe(true);
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByTestId('work-report-detail-drawer').getAttribute('aria-hidden')).toBe('true');
    });
    expect(screen.getByTestId('work-plan-detail-drawer').classList.contains('is-open')).toBe(true);

    // Second Escape closes the plan drawer.
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-detail-drawer').getAttribute('aria-hidden')).toBe('true');
    });
  });

  it('preserves send_failed retry when drawer closes mid-dispatch and clears retry when plan is deleted', async () => {
    const plan = makePlan({ id: 'wp_retry', serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    let rejectSend!: (err: unknown) => void;
    let sendCalls = 0;
    let markCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/mark-executed')) {
        markCalls += 1;
        return jsonResponse({ plan: { ...plan, status: WORK_PLAN_STATUSES.ACTIVE }, executionPrompt: 'Run wp_retry' });
      }
      if (url.includes('/session/send')) {
        sendCalls += 1;
        if (sendCalls === 1) {
          return new Promise<Response>((_, reject) => {
            rejectSend = reject;
          });
        }
        return jsonResponse({ ok: true });
      }
      if (method === 'DELETE' && url.includes('/wp_retry')) {
        return jsonResponse({ ok: true, deleted: true });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_retry`)) {
        return jsonResponse({ plan, feedbackReports: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    render(<WorkReportsView onClose={vi.fn()} initialTab="plans" />);

    fireEvent.click(await screen.findByTestId('work-plan-card-wp_retry'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-execute'));
    await waitFor(() => {
      expect(typeof rejectSend).toBe('function');
    });

    // Close drawer while send is in flight!
    fireEvent.click(screen.getByTestId('work-plan-drawer-close'));
    await act(async () => {
      rejectSend(new Error('daemon_offline'));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Retry banner MUST still appear at the top of Plans view.
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-retry-send')).toBeTruthy();
    });

    // Retrying sends prompt WITHOUT re-calling mark-executed.
    fireEvent.click(screen.getByTestId('work-plans-retry-send'));
    await waitFor(() => {
      expect(sendCalls).toBe(2);
    });
    expect(markCalls).toBe(1);

    // Deleting a plan clears any pending retry belonging to that plan.
    sendCalls = 0;
    markCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/mark-executed')) {
        markCalls += 1;
        return jsonResponse({ plan: { ...plan, status: WORK_PLAN_STATUSES.ACTIVE }, executionPrompt: 'Run again' });
      }
      if (url.includes('/session/send')) {
        sendCalls += 1;
        return jsonResponse({ error: 'offline' }, 503);
      }
      if (method === 'DELETE' && url.includes('/wp_retry')) {
        return jsonResponse({ ok: true, deleted: true });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_retry`)) {
        return jsonResponse({ plan, feedbackReports: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    fireEvent.click(await screen.findByTestId('work-plan-exec-btn-wp_retry'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-retry-send')).toBeTruthy();
    });
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_retry'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-delete'));
    fireEvent.click(screen.getByTestId('work-plan-drawer-delete'));
    await waitFor(() => {
      expect(screen.queryByTestId('work-plans-retry-send')).toBeNull();
    });
  });

  it('dispatches whole plan and single step via mark-executed + session/send, handles unbound and send failure retry', async () => {
    const boundPlan = makePlan({ id: 'wp_bound', serverId: 'srv-1', sessionName: 'deck_alpha_brain' });
    const unboundPlan = makePlan({
      id: 'wp_unbound',
      title: 'Unbound plan',
      serverId: null,
      serverName: null,
      sessionName: null,
      sessionLabel: null,
    });
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    let failSendOnce = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      calls.push({ url, method, body });

      if (url.includes('/mark-executed')) {
        const plan = url.includes('wp_unbound') ? unboundPlan : boundPlan;
        return jsonResponse({
          plan: { ...plan, status: WORK_PLAN_STATUSES.ACTIVE },
          executionPrompt: `Execute Work Plan: ${plan.title}`,
        });
      }
      if (url.includes('/session/send')) {
        if (failSendOnce) {
          failSendOnce = false;
          return jsonResponse({ error: 'daemon_offline' }, 503);
        }
        return jsonResponse({ ok: true });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_unbound`)) {
        return jsonResponse({ plan: unboundPlan, feedbackReports: [] });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_bound`)) {
        return jsonResponse({ plan: boundPlan, feedbackReports: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([boundPlan, unboundPlan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    render(<WorkReportsView onClose={vi.fn()} initialTab="plans" />);

    await waitFor(() => {
      expect(screen.getByTestId('work-plan-exec-btn-wp_unbound')).toBeTruthy();
    });

    // Boundary check: executing an unbound plan NEVER sends /api/server/undefined/session/send.
    fireEvent.click(screen.getByTestId('work-plan-exec-btn-wp_unbound'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-missing-target-hint')).toBeTruthy();
    });
    expect(calls.some((c) => c.url.includes('undefined') || c.url.includes('/session/send'))).toBe(false);
    expect(calls.some((c) => c.url.includes('/mark-executed'))).toBe(false);
    fireEvent.click(screen.getByTestId('work-plan-drawer-close'));

    // Partial failure boundary check: mark-executed succeeds, session/send fails -> shows retry without re-marking.
    fireEvent.click(screen.getByTestId('work-plan-exec-btn-wp_bound'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-retry-send')).toBeTruthy();
    });
    const markCountBeforeRetry = calls.filter((c) => c.url.includes('/mark-executed')).length;
    expect(markCountBeforeRetry).toBe(1);

    fireEvent.click(screen.getByTestId('work-plans-retry-send'));
    await waitFor(() => {
      expect(calls.filter((c) => c.url.includes('/session/send')).length).toBe(2);
    });
    expect(calls.filter((c) => c.url.includes('/mark-executed')).length).toBe(1);

    // Single-step execution inside drawer passes stepId to mark-executed and dispatches to target session.
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_bound'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-step-exec-step-1')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-plan-step-exec-step-1'));
    await waitFor(() => {
      const stepMark = calls.find((c) => c.url.includes('/mark-executed') && c.body?.stepId === 'step-1');
      expect(stepMark).toBeTruthy();
    });
  });

  it('toggles steps, jumps bidirectionally between plan and linked feedback report, and isolates viewer controls', async () => {
    const plan = makePlan({ id: 'wp_1' });
    const viewerPlan = makePlan({
      id: 'wp_viewer',
      title: 'Shared Team Plan',
      accessRole: WORK_REPORT_ACCESS_ROLES.VIEWER,
      ownerDisplayName: 'Bob',
      groupName: 'Ops Team',
    });
    const fbReport = makeReport({ id: 'wr_fb_1', subjectKind: WORK_PLAN_SUBJECT_KIND, subjectId: 'wp_1' });
    const patchCalls: Array<Record<string, unknown>> = [];
    const listUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PATCH' && url.includes(`${WORK_PLANS_API_PATH}/wp_1`)) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchCalls.push(body);
        return jsonResponse({ plan });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_1`)) {
        return jsonResponse({ plan, feedbackReports: [fbReport] } satisfies WorkPlanDetailResponse);
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_viewer`)) {
        return jsonResponse({ plan: viewerPlan, feedbackReports: [] } satisfies WorkPlanDetailResponse);
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        listUrls.push(url);
        return jsonResponse(makePlanListResponse([plan, viewerPlan], {
          groups: [{ groupId: 'grp_ops', groupName: 'Ops Team', count: 2 }],
        }));
      }
      if (url.includes(WORK_REPORTS_API_PATH)) {
        return jsonResponse(makeReportListResponse([fbReport]));
      }
      return jsonResponse({});
    }));

    render(<WorkReportsView onClose={vi.fn()} />);

    // Start on Reports tab -> click "View Plan" pill on linked report card.
    await waitFor(() => {
      expect(screen.getByTestId('work-report-open-plan-wr_fb_1')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-report-open-plan-wr_fb_1'));

    // Jumps to Plans tab and opens plan detail drawer with linked feedback report.
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-feedback-report-wr_fb_1')).toBeTruthy();
    });
    // Conditional neutral group scope selector renders when groups.length > 0.
    expect(screen.getByTestId('work-plans-scope-bar')).toBeTruthy();

    // Toggle step-1 checkbox sends stepPatch.
    fireEvent.click(screen.getByTestId('work-plan-step-check-step-1'));
    await waitFor(() => {
      expect(patchCalls.some((p) => (p.stepPatch as Record<string, unknown> | undefined)?.stepId === 'step-1')).toBe(true);
    });

    // Click linked feedback report inside plan drawer -> opens WorkReportDetailDrawer with "View Plan" pill.
    fireEvent.click(screen.getByTestId('work-plan-feedback-report-wr_fb_1'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-drawer-open-plan')).toBeTruthy();
    });

    // Clicking "View Plan" inside report drawer closes report drawer and returns to plan.
    fireEvent.click(screen.getByTestId('work-report-drawer-open-plan'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-detail-drawer').getAttribute('aria-hidden')).toBe('true');
      expect(screen.getByTestId('work-plan-detail-drawer').classList.contains('is-open')).toBe(true);
    });

    // Switch scope to group.
    fireEvent.click(screen.getByTestId('work-plan-drawer-close'));
    fireEvent.click(screen.getByTestId('work-plans-scope-group-grp_ops'));
    await waitFor(() => {
      expect(listUrls.some((u) => u.includes('scope=group') && u.includes('groupId=grp_ops'))).toBe(true);
    });

    // Viewer plan hides all mutating/execute controls on both card and detail drawer.
    expect(screen.queryByTestId('work-plan-exec-btn-wp_viewer')).toBeNull();
    expect(screen.queryByTestId('work-plan-star-btn-wp_viewer')).toBeNull();
    expect(screen.queryByTestId('work-plan-pause-btn-wp_viewer')).toBeNull();

    fireEvent.click(await screen.findByTestId('work-plan-card-wp_viewer'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-readonly-hint')).toBeTruthy();
    });
    expect(screen.queryByTestId('work-plan-drawer-execute')).toBeNull();
    expect(screen.queryByTestId('work-plan-drawer-edit')).toBeNull();
    expect(screen.queryByTestId('work-plan-drawer-delete')).toBeNull();
    expect(screen.queryByTestId('work-plan-drawer-status-select')).toBeNull();
    expect(screen.queryByTestId('work-plan-note-section')).toBeNull();
    expect(screen.queryByTestId('work-plan-step-check-step-1')).toBeNull();
    expect(screen.queryByTestId('work-plan-step-exec-step-1')).toBeNull();
  });

  it('skips overlapping silent polls during initial detail GET so loading never gets stuck', async () => {
    const plan = makePlan({ id: 'wp_slow' });
    const fbReport = makeReport({ id: 'wr_slow_fb', subjectId: 'wp_slow', title: 'Slow feedback arrived' });
    let resolveInitialDetail!: (res: Response) => void;
    let detailCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_slow`)) {
        detailCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveInitialDetail = resolve;
        });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      render(<WorkReportsView onClose={vi.fn()} initialTab="plans" />);

      fireEvent.click(await screen.findByTestId('work-plan-card-wp_slow'));
      await waitFor(() => {
        expect(detailCalls).toBe(1);
      });

      // Trigger both a poll tick and visibilitychange while the initial GET is still in flight.
      await act(async () => {
        vi.advanceTimersByTime(WORK_PLAN_DETAIL_POLL_MS);
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });
      // Overlapping silent refresh must be skipped so initial GET is never preempted.
      expect(detailCalls).toBe(1);

      await act(async () => {
        resolveInitialDetail(jsonResponse({ plan, feedbackReports: [fbReport] } satisfies WorkPlanDetailResponse));
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByTestId('work-plan-feedback-report-wr_slow_fb')).toBeTruthy();
      });
      expect(screen.getByTestId('work-plan-section-feedback').textContent).not.toContain('Loading');
    } finally {
      vi.useRealTimers();
    }
  });

  it('scopes retry notice to failing plan only and invalidates stale retry on rebind or late failure', async () => {
    let planA = makePlan({ id: 'wp_a', title: 'Plan A', serverId: 'srv-1', sessionName: 'deck_a_brain' });
    let planB = makePlan({ id: 'wp_b', title: 'Plan B', serverId: 'srv-1', sessionName: 'deck_b_brain' });
    let rejectLateSend: ((err: unknown) => void) | null = null;
    let sendCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;

      if (url.includes('/mark-executed')) {
        return jsonResponse({ plan: { ...planA, status: WORK_PLAN_STATUSES.ACTIVE }, executionPrompt: 'Run A' });
      }
      if (url.includes('/session/send')) {
        sendCalls += 1;
        if (sendCalls === 1) {
          return jsonResponse({ error: 'offline_1' }, 503);
        }
        return new Promise<Response>((_, reject) => {
          rejectLateSend = reject;
        });
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'POST') {
        planA = {
          ...planA,
          serverId: (body?.serverId as string | null) ?? null,
          serverName: (body?.serverName as string | null) ?? null,
          sessionName: (body?.sessionName as string | null) ?? null,
          sessionLabel: (body?.sessionLabel as string | null) ?? null,
        };
        return jsonResponse({ plan: planA, created: false, updated: true });
      }
      if (method === 'PATCH' && url.includes('/wp_b')) {
        planB = { ...planB, title: String(body?.title ?? planB.title) };
        return jsonResponse({ plan: planB });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_a`)) {
        return jsonResponse({ plan: planA, feedbackReports: [] });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_b`)) {
        return jsonResponse({ plan: planB, feedbackReports: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([planA, planB]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    render(
      <WorkReportsView
        onClose={vi.fn()}
        initialTab="plans"
        availableSessions={[
          { serverId: 'srv-1', serverName: 'S1', sessionName: 'deck_a_brain', sessionLabel: 'A' },
          { serverId: 'srv-2', serverName: 'S2', sessionName: 'deck_new_brain', sessionLabel: 'New' },
        ]}
      />,
    );

    // 1. Plan A fails -> retry banner appears for Plan A.
    fireEvent.click(await screen.findByTestId('work-plan-exec-btn-wp_a'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-retry-send')).toBeTruthy();
    });

    // 2. Edit Plan B -> Plan B success notice MUST NOT display Plan A's retry button.
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_b'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-edit'));
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Plan B updated' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-notice').textContent).toContain('updated');
    });
    expect(screen.queryByTestId('work-plans-retry-send')).toBeNull();
    fireEvent.click(screen.getByTestId('work-plan-drawer-close'));

    // 3. Open Plan A -> start a second dispatch targeting srv-1, rebind A -> srv-2 mid-flight,
    //    then resolve late failure -> MUST NOT resurrect stale retry targeting srv-1.
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_a'));
    expect(screen.getByTestId('work-plan-drawer-retry-send')).toBeTruthy();
    fireEvent.click(screen.getByTestId('work-plan-drawer-execute'));
    await waitFor(() => {
      expect(typeof rejectLateSend).toBe('function');
    });

    fireEvent.click(screen.getByTestId('work-plan-drawer-edit'));
    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    fireEvent.click(await screen.findByTestId('work-plan-editor-picker-tab-remoteServers'));
    fireEvent.click(await screen.findByTestId('work-plan-editor-picker-option-srv-2-deck_new_brain'));
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-modal').getAttribute('aria-hidden')).toBe('true');
      expect(screen.queryByTestId('work-plan-drawer-retry-send')).toBeNull();
    });

    await act(async () => {
      rejectLateSend!(new Error('late_old_target_failure'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('work-plan-drawer-retry-send')).toBeNull();
    expect(screen.queryByTestId('work-plans-retry-send')).toBeNull();
  });

  it('retries ad-hoc dispatch on unbound plans in both drawer and list, and still invalidates on persistent binding change', async () => {
    let plan = makePlan({
      id: 'wp_adhoc',
      title: 'Adhoc plan',
      serverId: null,
      serverName: null,
      sessionName: null,
      sessionLabel: null,
    });
    let markCalls = 0;
    const sentTargets: string[] = [];
    let failCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;

      if (url.includes('/mark-executed')) {
        markCalls += 1;
        return jsonResponse({
          plan: { ...plan, status: WORK_PLAN_STATUSES.ACTIVE },
          executionPrompt: 'Run adhoc',
        });
      }
      if (url.includes('/session/send')) {
        sentTargets.push(`${url}|${String(body?.sessionName ?? '')}`);
        if (failCount > 0) {
          failCount -= 1;
          return jsonResponse({ error: 'adhoc_offline' }, 503);
        }
        return jsonResponse({ ok: true });
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'POST') {
        plan = {
          ...plan,
          serverId: (body?.serverId as string | null) ?? null,
          serverName: (body?.serverName as string | null) ?? null,
          sessionName: (body?.sessionName as string | null) ?? null,
          sessionLabel: (body?.sessionLabel as string | null) ?? null,
        };
        return jsonResponse({ plan, created: false, updated: true });
      }
      if (url.includes(`${WORK_PLANS_API_PATH}/wp_adhoc`)) {
        return jsonResponse({ plan, feedbackReports: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH)) {
        return jsonResponse(makePlanListResponse([plan]));
      }
      return jsonResponse(makeReportListResponse([]));
    }));

    render(
      <WorkReportsView
        onClose={vi.fn()}
        initialTab="plans"
        availableSessions={[
          { serverId: 'srv-adhoc', serverName: 'Adhoc', sessionName: 'deck_adhoc', sessionLabel: 'Adhoc Brain' },
          { serverId: 'srv-bound', serverName: 'Bound', sessionName: 'deck_bound', sessionLabel: 'Bound Brain' },
        ]}
      />,
    );

    // 1. Ad-hoc dispatch fails -> drawer retry button MUST stay visible with target label & resend to srv-adhoc.
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_adhoc'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-target-select'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-picker-option-srv-adhoc-deck_adhoc'));
    failCount = 1;
    fireEvent.click(screen.getByTestId('work-plan-drawer-execute'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-drawer-retry-send')).toBeTruthy();
      expect(screen.getByTestId('work-plan-drawer-retry-target').textContent).toContain('deck_adhoc');
    });
    fireEvent.click(screen.getByTestId('work-plan-drawer-retry-send'));
    await waitFor(() => {
      expect(sentTargets).toHaveLength(2);
    });
    expect(markCalls).toBe(1);
    expect(sentTargets[0]).toContain('/api/server/srv-adhoc/session/send|deck_adhoc');
    expect(sentTargets[1]).toContain('/api/server/srv-adhoc/session/send|deck_adhoc');

    // Wait for step 1 retry completion to clear the old retry button and re-enable execute.
    await waitFor(() => {
      expect(screen.queryByTestId('work-plans-retry-send')).toBeNull();
      expect((screen.getByTestId('work-plan-drawer-execute') as HTMLButtonElement).disabled).toBe(false);
    });

    // 2. Ad-hoc dispatch fails again -> close drawer -> list retry MUST still resend to srv-adhoc without re-marking.
    markCalls = 0;
    sentTargets.length = 0;
    failCount = 1;
    fireEvent.click(screen.getByTestId('work-plan-drawer-execute'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-retry-send')).toBeTruthy();
      expect((screen.getByTestId('work-plans-retry-send') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('work-plan-drawer-close'));
    fireEvent.click(screen.getByTestId('work-plans-retry-send'));
    await waitFor(() => {
      expect(sentTargets).toHaveLength(2);
    });
    expect(markCalls).toBe(1);
    expect(sentTargets[1]).toContain('/api/server/srv-adhoc/session/send|deck_adhoc');

    await waitFor(() => {
      expect(screen.queryByTestId('work-plans-retry-send')).toBeNull();
    });

    // 3. Ad-hoc failure followed by binding the plan persistently (null -> srv-bound) MUST invalidate the retry.
    failCount = 1;
    fireEvent.click(await screen.findByTestId('work-plan-card-wp_adhoc'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-target-select'));
    fireEvent.click(await screen.findByTestId('work-plan-drawer-picker-option-srv-adhoc-deck_adhoc'));
    fireEvent.click(screen.getByTestId('work-plan-drawer-execute'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-drawer-retry-send')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-plan-drawer-edit'));
    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    fireEvent.click(await screen.findByTestId('work-plan-editor-picker-option-srv-bound-deck_bound'));
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-modal').getAttribute('aria-hidden')).toBe('true');
      expect(screen.queryByTestId('work-plan-drawer-retry-send')).toBeNull();
      expect(screen.queryByTestId('work-plans-retry-send')).toBeNull();
    });
  });

  it('places scope bar, KPI strip, filter bar, and list inside one scroll container with collapsible filters and readable origins', async () => {
    const encodedPlan = makePlan({
      id: 'wp_enc',
      title: 'Encoded Plan Origin',
      serverName: 'server',
      projectName: null,
      sessionLabel: null,
      sessionName: 'deck_u5bf9_u63a5_brain',
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      items: [encodedPlan],
      total: 1,
      page: 1,
      pageSize: 20,
      counts: makePlanCounts({ byProject: [{ projectName: 'deck_sub_hidden', count: 1 }, { projectName: 'Alpha', count: 2 }] }),
      groups: [{ groupId: 'grp_1', groupName: 'Ops', count: 1 }],
    } satisfies WorkPlanListResponse)));

    const onJumpToSession = vi.fn();
    render(<WorkReportsView onClose={vi.fn()} initialTab="plans" onJumpToSession={onJumpToSession} />);
    await screen.findByTestId('work-plan-card-wp_enc');

    const scrollContainer = screen.getByTestId('work-plans-scroll-container');
    expect(scrollContainer.contains(screen.getByTestId('work-plans-scope-bar'))).toBe(true);
    expect(scrollContainer.contains(screen.getByTestId('work-plans-kpi-grid'))).toBe(true);
    expect(scrollContainer.contains(screen.getByTestId('work-plans-filter-bar'))).toBe(true);
    expect(scrollContainer.contains(screen.getByTestId('work-plans-list'))).toBe(true);

    // Filter panel is collapsed by default; opening it hides opaque deck_sub_* source options.
    expect(screen.queryByTestId('work-plans-filter-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('work-plans-filter-toggle'));
    const select = screen.getByTestId('work-plans-project-select');
    expect(select.textContent).toContain('Alpha (2)');
    expect(select.textContent).not.toContain('deck_sub_hidden');

    // Readable decoded origin pill jumps straight to session.
    const originBtn = screen.getByTestId('work-plan-origin-btn-wp_enc');
    expect(originBtn.textContent).toBe('对接 · server');
    fireEvent.click(originBtn);
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_u5bf9_u63a5_brain', 'Encoded Plan Origin');
  });

  it('filters plans by date range across multiple pages with exact totals and keeps opaque jump fallback', async () => {
    const now = Date.now();
    const recentTs = now - 2 * 60 * 60 * 1000;
    const oldTs = now - 40 * 24 * 60 * 60 * 1000;
    // 102 recent plans + 3 old plans spanning 2 MAX_PAGE_SIZE=100 pages (sorted updatedAt DESC).
    const allPlans = [
      ...Array.from({ length: 102 }, (_, i) => makePlan({
        id: `wp_recent_${i}`,
        title: `Recent Plan ${i}`,
        updatedAt: recentTs - i * 1000,
        serverName: i === 0 ? null : 'srv',
        projectName: null,
        sessionLabel: null,
        sessionName: i === 0 ? 'deck_sub_plan_opaque' : 'deck_alpha_brain',
      })),
      ...Array.from({ length: 3 }, (_, i) => makePlan({
        id: `wp_old_${i}`,
        title: `Old Plan ${i}`,
        updatedAt: oldTs - i * 1000,
      })),
    ];

    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const parsed = new URL(url, 'http://localhost');
      const pg = Number(parsed.searchParams.get('page') ?? '1');
      const ps = Number(parsed.searchParams.get('pageSize') ?? '20');
      const status = parsed.searchParams.get('status');
      const source = status ? allPlans.filter((p) => p.status === status) : allPlans;
      const start = (pg - 1) * ps;
      return jsonResponse({
        items: source.slice(start, start + ps),
        total: source.length,
        page: pg,
        pageSize: ps,
        counts: makePlanCounts({ total: allPlans.length }),
        groups: [],
      } satisfies WorkPlanListResponse);
    }));

    const onJumpToSession = vi.fn();
    render(<WorkReportsView onClose={vi.fn()} initialTab="plans" onJumpToSession={onJumpToSession} />);
    await screen.findByTestId('work-plan-card-wp_recent_0');

    // Opaque deck_sub_* plan with zero display labels still exposes a clickable jump button.
    const opaqueBtn = screen.getByTestId('work-plan-origin-btn-wp_recent_0');
    expect(opaqueBtn.textContent).not.toContain('deck_sub_');
    fireEvent.click(opaqueBtn);
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_sub_plan_opaque', 'Recent Plan 0');

    // Expand filter panel and select 7d date range -> scans page 1 & page 2 with starredFirst=false,
    // yields exact 102 total (6 pages of 20), and updates active filter badge to 1.
    fireEvent.click(screen.getByTestId('work-plans-filter-toggle'));
    fireEvent.click(screen.getByTestId('work-plans-date-7d'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plans-filter-badge').textContent).toBe('1');
      expect(calls.some((u) => u.includes('starredFirst=false') && u.includes('page=2'))).toBe(true);
      expect(screen.getByTestId('work-plans-pagination').textContent).toContain('1 / 6');
    });
    expect(screen.queryByTestId('work-plan-card-wp_old_0')).toBeNull();
  });

  it('retries date-range and draft+paused scans from page 1 when concurrent updates shift rows across pages, and errors on persistent drift', async () => {
    const now = Date.now();
    const baseTs = now - 60 * 60 * 1000;
    const fromTs = now - 24 * 60 * 60 * 1000;
    // Build 101 in-range plans ordered by updatedAt DESC.
    const plans = Array.from({ length: 101 }, (_, i) => makePlan({
      id: `wp_${i}`,
      title: `Plan ${i}`,
      status: i % 2 === 0 ? WORK_PLAN_STATUSES.DRAFT : WORK_PLAN_STATUSES.PAUSED,
      updatedAt: baseTs - i * 1000,
    }));

    // Simulate wp_100 moving to index 0 right before the first page=2 fetch.
    let shiftedOnce = false;
    let pageCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input), 'http://localhost');
      const pg = Number(parsed.searchParams.get('page') ?? '1');
      const ps = Number(parsed.searchParams.get('pageSize') ?? '100');
      pageCalls += 1;
      if (pg === 2 && !shiftedOnce) {
        shiftedOnce = true;
        const moved = plans.pop()!;
        moved.updatedAt = baseTs + 5_000;
        plans.unshift(moved);
      }
      const start = (pg - 1) * ps;
      return jsonResponse({
        items: plans.slice(start, start + ps),
        total: plans.length,
        page: pg,
        pageSize: ps,
        counts: makePlanCounts({ total: plans.length }),
        groups: [],
      } satisfies WorkPlanListResponse);
    }));

    const res = await listWorkPlansInDateRange({ scope: 'mine' }, fromTs, 6, 20);
    expect(shiftedOnce).toBe(true);
    // Retried from page 1 after detecting duplicate wp_99 on page 2.
    expect(pageCalls).toBe(4);
    expect(res.total).toBe(101);
    expect(res.items.map((p) => p.id)).toEqual(['wp_99']);

    // Verify page 1 contains moved wp_100 and never duplicates wp_99.
    const page1 = await listWorkPlansInDateRange({ scope: 'mine' }, fromTs, 1, 20);
    expect(page1.items[0]!.id).toBe('wp_100');
    expect(new Set(page1.items.map((p) => p.id)).size).toBe(20);

    // Persistent drift across all retry attempts rejects cleanly (surfaces UI error + Retry).
    let driftTick = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input), 'http://localhost');
      const pg = Number(parsed.searchParams.get('page') ?? '1');
      const ps = Number(parsed.searchParams.get('pageSize') ?? '100');
      if (pg === 2) {
        driftTick += 1;
        return jsonResponse({
          items: [plans[0]!], // Always duplicate wp_100 from page 1
          total: plans.length,
          page: pg,
          pageSize: ps,
          counts: makePlanCounts({ total: plans.length }),
          groups: [],
        } satisfies WorkPlanListResponse);
      }
      return jsonResponse({
        items: plans.slice(0, ps),
        total: plans.length,
        page: pg,
        pageSize: ps,
        counts: makePlanCounts({ total: plans.length }),
        groups: [],
      } satisfies WorkPlanListResponse);
    }));

    await expect(listWorkPlansInDateRange({ scope: 'mine' }, fromTs, 1, 20)).rejects.toThrow();
    expect(driftTick).toBe(3);

    // Draft + paused combined scan with date range uses ONE mixed-status scan so a plan
    // transitioning paused -> draft mid-request cannot vanish between two separate snapshots.
    const statusFilteredCalls: Array<string | null> = [];
    const singlePlan = makePlan({
      id: 'wp_transition',
      title: 'Transitioning Plan',
      status: WORK_PLAN_STATUSES.PAUSED,
      updatedAt: baseTs,
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const parsed = new URL(String(input), 'http://localhost');
      const status = parsed.searchParams.get('status');
      statusFilteredCalls.push(status);
      const items = status ? (singlePlan.status === status ? [singlePlan] : []) : [singlePlan];
      return jsonResponse({
        items,
        total: items.length,
        page: 1,
        pageSize: 100,
        counts: makePlanCounts({ total: items.length }),
        groups: [],
      } satisfies WorkPlanListResponse);
    }));
    const combinedRes = await listDraftAndPausedWorkPlans({ scope: 'mine' }, 1, 20, fromTs);
    expect(statusFilteredCalls).toEqual([null]);
    expect(combinedRes.total).toBe(1);
    expect(combinedRes.items.map((p) => p.id)).toEqual(['wp_transition']);

    // Persistent drift rejects with typed WorkPlanScanDriftError (never leaks raw English in UI).
    await expect((async () => {
      let tick = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const parsed = new URL(String(input), 'http://localhost');
        const pg = Number(parsed.searchParams.get('page') ?? '1');
        if (pg === 2) tick += 1;
        return jsonResponse({
          items: pg === 2 ? [plans[0]!] : plans.slice(0, 100),
          total: plans.length,
          page: pg,
          pageSize: 100,
          counts: makePlanCounts({ total: plans.length }),
          groups: [],
        } satisfies WorkPlanListResponse);
      }));
      await listDraftAndPausedWorkPlans({ scope: 'mine' }, 1, 20, fromTs);
      expect(tick).toBe(3);
    })()).rejects.toBeInstanceOf(WorkPlanScanDriftError);

    // Through the real UI, exhausted drift scan renders the localized `workPlans.loadFailed` text.
    render(<WorkReportsView onClose={vi.fn()} initialTab="plans" />);
    await screen.findByTestId('work-plan-card-wp_0');
    fireEvent.click(screen.getByTestId('work-plans-filter-toggle'));
    fireEvent.click(screen.getByTestId('work-plans-date-7d'));
    const errorEl = await screen.findByTestId('work-plans-error');
    expect(errorEl.textContent).toContain(enLocale.workPlans.loadFailed);
    expect(errorEl.textContent).not.toContain('work_plan_scan_drift');
    expect(errorEl.textContent).not.toContain('Work plans changed while loading');
  });

  it('maintains 100% workPlans key parity across all 7 locale files', () => {
    const locales = {
      en: enLocale.workPlans,
      'zh-CN': zhCNLocale.workPlans,
      'zh-TW': zhTWLocale.workPlans,
      es: esLocale.workPlans,
      ru: ruLocale.workPlans,
      ja: jaLocale.workPlans,
      ko: koLocale.workPlans,
    };
    const baseKeys = Object.keys(locales.en).sort();
    expect(baseKeys.length).toBeGreaterThan(50);
    for (const [name, dict] of Object.entries(locales)) {
      const keys = Object.keys(dict).sort();
      expect(keys, `locale ${name} key mismatch`).toEqual(baseKeys);
      for (const k of keys) {
        expect((dict as Record<string, string>)[k].trim().length, `empty ${name}.${k}`).toBeGreaterThan(0);
      }
    }
  });
});
