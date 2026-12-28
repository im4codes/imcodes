/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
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
        steps: [{ id: 'step-1', title: 'Add alert rule', detail: 'CPU > 80%' }],
      });
    });

    // Newly created plan opens in detail drawer; edit it and verify PATCH preserves step id & status.
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-drawer-edit')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-plan-drawer-edit'));
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Rollout monitoring v2' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));

    await waitFor(() => {
      const patchReq = requests.find((r) => r.method === 'PATCH' && r.url.includes('/wp_new'));
      expect(patchReq).toBeTruthy();
      expect(patchReq!.body).toMatchObject({
        title: 'Rollout monitoring v2',
        steps: [{ id: 'step-1', title: 'Add alert rule', detail: 'CPU > 80%', status: 'pending' }],
      });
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
