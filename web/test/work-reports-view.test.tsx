/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  WORK_REPORTS_API_PATH,
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_REVIEW_STATUSES,
  WORK_REPORT_SOURCE_KINDS,
  emptyWorkReportCategoryCounts,
  makeHistoricalServerFilterKey,
  type WorkReportListResponse,
  type WorkReportRecord,
} from '@shared/work-reports.js';
import { sanitizeProjectName } from '@shared/sanitize-project-name.js';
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

const saveBlobViaDownloadAnchorMock = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => stableUseTranslationResult,
}));

vi.mock('../src/browser-download.js', () => ({
  saveBlobViaDownloadAnchor: saveBlobViaDownloadAnchorMock,
}));

import { WorkReportsEntryButton } from '../src/components/WorkReportsEntryButton.js';
import { WorkReportsView } from '../src/components/WorkReportsView.js';
import {
  applyWorkReportCounts,
  clearWorkReportsStore,
  getWorkReportsBadgeState,
  setWorkReportsAuthScope,
} from '../src/work-reports-store.js';
import {
  downloadWorkReportsMarkdown,
  listTodayDoneWorkReportIdsForExport,
  listTodayDoneWorkReports,
} from '../src/api/work-reports.js';
import { configureApiKey } from '../src/api.js';
import { subscribeDeliverableOpenRemote } from '../src/deliverable-navigation.js';

function makeCounts(overrides: Partial<WorkReportListResponse['counts']> = {}): WorkReportListResponse['counts'] {
  return {
    total: 2,
    unread: 1,
    needsDecision: 1,
    todayDone: 1,
    failedOrAttention: 1,
    starred: 0,
    byCategory: emptyWorkReportCategoryCounts(),
    byProject: [{ projectName: 'Alpha', count: 1 }, { projectName: 'Beta', count: 1 }],
    ...overrides,
  };
}

function makeReport(overrides: Partial<WorkReportRecord> = {}): WorkReportRecord {
  const now = Date.now();
  return {
    id: 'wr_1',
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
    sourceRef: 'tsk_1',
    subjectKind: null,
    subjectId: null,
    category: WORK_REPORT_CATEGORIES.DECISION_REQUEST,
    outcome: WORK_REPORT_OUTCOMES.ATTENTION,
    title: 'Deploy approval needed',
    summary: 'Staging passed all checks. Waiting for rollout approval.',
    structuredBody: {
      metrics: [
        { label: 'Tests', value: '128/128', tone: 'positive' },
        { label: 'Latency', value: '42ms', tone: 'neutral' },
      ],
      highlights: ['Zero regressions across API suite'],
      risksOrDecisions: ['Confirm production window'],
      nextSteps: ['Roll out canary to 10%'],
      detailsMarkdown: 'Full log summary here.',
    },
    deliverableIds: ['del_1'],
    linkedDeliverables: [
      {
        id: 'del_1',
        userId: 'u1',
        serverId: 'srv-1',
        serverName: 'Server One',
        sessionName: 'deck_alpha_brain',
        sessionLabel: 'Alpha Brain',
        projectDir: '/work/alpha',
        groupKey: null,
        title: 'Release Artifacts',
        summary: 'Report and unsafe link test',
        category: 'doc',
        pinned: false,
        tags: [],
        sourceEventId: null,
        items: [
          {
            id: 'di_doc',
            kind: 'cloud_doc',
            name: 'Launch Plan.docx',
            cloudDocId: 'cdoc_abc',
          },
          {
            id: 'di_url_ok',
            kind: 'url',
            name: 'Dashboard',
            targetUrl: 'https://example.com/report',
          },
          {
            id: 'di_url_bad',
            kind: 'url',
            name: 'Unsafe Link',
            targetUrl: 'javascript:alert(1)',
          },
        ],
        createdAt: now - 60_000,
        updatedAt: now - 60_000,
      },
    ],
    tags: ['release'],
    dedupKey: null,
    reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
    starred: false,
    starredAt: null,
    userNote: '',
    reportedAt: now - 120_000,
    createdAt: now - 120_000,
    updatedAt: now - 120_000,
    ...overrides,
  };
}

function makeViewerReport(overrides: Partial<WorkReportRecord> = {}): WorkReportRecord {
  return makeReport({
    id: 'wr_viewer',
    ownerUserId: 'u2',
    ownerDisplayName: 'Bob',
    accessRole: WORK_REPORT_ACCESS_ROLES.VIEWER,
    groupId: 'grp_ops',
    groupName: 'Ops Team',
    projectName: 'Beta',
    category: WORK_REPORT_CATEGORIES.TASK_RESULT,
    outcome: WORK_REPORT_OUTCOMES.SUCCESS,
    reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ,
    title: 'Shared nightly report',
    summary: 'All services healthy.',
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  clearWorkReportsStore();
});

afterEach(() => {
  cleanup();
  configureApiKey('');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Work Reports Center', () => {
  it('maintains 100% 7-locale parity for workReports keys', () => {
    const locales: Record<string, { workReports?: Record<string, string> }> = {
      en: enLocale,
      'zh-CN': zhCNLocale,
      'zh-TW': zhTWLocale,
      es: esLocale,
      ru: ruLocale,
      ja: jaLocale,
      ko: koLocale,
    };
    const baseKeys = Object.keys(enLocale.workReports).sort();
    expect(baseKeys.length).toBeGreaterThan(70);
    for (const [lang, bundle] of Object.entries(locales)) {
      expect(Object.keys(bundle.workReports ?? {}).sort(), `locale mismatch: ${lang}`).toEqual(baseKeys);
    }
  });

  it('updates WorkReportsEntryButton badge from external store without App root state', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      items: [],
      total: 0,
      page: 1,
      pageSize: 1,
      counts: makeCounts({ unread: 0, needsDecision: 0, failedOrAttention: 0 }),
      groups: [],
    })));

    render(
      <WorkReportsEntryButton
        className="btn work-reports-entry-btn"
        testId="desktop-work-reports-btn"
        badgeTestId="desktop-work-reports-badge"
        active={false}
        title="Work Reports"
        ariaLabel="Work Reports"
        enabled={false}
        onClick={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('desktop-work-reports-badge')).toBeNull();

    act(() => {
      applyWorkReportCounts(makeCounts({ unread: 4, needsDecision: 0, failedOrAttention: 0 }));
    });
    expect(screen.getByTestId('desktop-work-reports-badge').textContent).toBe('4');
    expect(screen.getByTestId('desktop-work-reports-btn').classList.contains('is-attention')).toBe(false);

    act(() => {
      applyWorkReportCounts(makeCounts({ unread: 12, needsDecision: 2, failedOrAttention: 1 }));
    });
    expect(screen.getByTestId('desktop-work-reports-badge').textContent).toBe('2');
    expect(screen.getByTestId('desktop-work-reports-btn').classList.contains('is-attention')).toBe(true);

    act(() => {
      applyWorkReportCounts(makeCounts({ unread: 150, needsDecision: 0, failedOrAttention: 0 }));
    });
    expect(screen.getByTestId('desktop-work-reports-badge').textContent).toBe('99+');

    act(() => {
      clearWorkReportsStore();
    });
    expect(screen.queryByTestId('desktop-work-reports-badge')).toBeNull();
  });

  it('hides scope bar when groups is empty, supports KPI filters, search/facets, and view modes', async () => {
    const ownerReport = makeReport();
    const secondReport = makeReport({
      id: 'wr_2',
      projectName: 'Beta',
      title: 'Beta nightly backup',
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
      category: WORK_REPORT_CATEGORIES.CRON_REPORT,
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ,
    });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return jsonResponse({
        items: [ownerReport, secondReport],
        total: 2,
        page: 1,
        pageSize: 20,
        counts: makeCounts(),
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    render(<WorkReportsView onClose={vi.fn()} onJumpToSession={vi.fn()} onOpenCloudDoc={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId('work-report-card-wr_1')).toBeTruthy();
    });
    // Standalone personal users never see group scope selector.
    expect(screen.queryByTestId('work-reports-scope-bar')).toBeNull();
    // Closed drawer stays hidden (aria-hidden=true, no is-open).
    const drawer = screen.getByTestId('work-report-detail-drawer');
    expect(drawer.getAttribute('aria-hidden')).toBe('true');
    expect(drawer.classList.contains('is-open')).toBe(false);

    // Unified scroll container holds KPI strip, filter bar, and report list.
    const scrollContainer = screen.getByTestId('work-reports-scroll-container');
    expect(scrollContainer.contains(screen.getByTestId('work-reports-kpi-grid'))).toBe(true);
    expect(scrollContainer.contains(screen.getByTestId('work-reports-filter-bar'))).toBe(true);
    expect(scrollContainer.contains(screen.getByTestId('work-reports-list'))).toBe(true);

    // Removed 3-mode view toggle (timeline / by_project / compact).
    expect(screen.queryByTestId('work-reports-mode-timeline')).toBeNull();
    expect(screen.queryByTestId('work-reports-mode-by_project')).toBeNull();
    expect(screen.queryByTestId('work-reports-mode-compact')).toBeNull();

    // Filter panel is collapsed by default; opening it reveals category, source, date, and starred controls.
    expect(screen.queryByTestId('work-reports-filter-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('work-reports-filter-toggle'));
    expect(screen.getByTestId('work-reports-filter-panel')).toBeTruthy();

    // KPI click adds needsDecisionOnly=true and shows badge count 1.
    fireEvent.click(screen.getByTestId('work-reports-kpi-needsDecision'));
    await waitFor(() => {
      expect(calls.some((u) => u.includes('needsDecisionOnly=true'))).toBe(true);
    });
    expect(screen.getByTestId('work-reports-filter-badge').textContent).toBe('1');

    // Selecting 7d then clicking todayDone (which overrides dateRange) must not double-count dateRange.
    fireEvent.click(screen.getByTestId('work-reports-date-7d'));
    expect(screen.getByTestId('work-reports-filter-badge').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('work-reports-kpi-todayDone'));
    expect(screen.getByTestId('work-reports-filter-badge').textContent).toBe('1');

    // Category, source, starred, active badge count, and clear filters.
    fireEvent.change(screen.getByTestId('work-reports-category-select'), { target: { value: 'cron_report' } });
    fireEvent.change(screen.getByTestId('work-reports-project-select'), { target: { value: 'Beta' } });
    fireEvent.click(screen.getByTestId('work-reports-starred-toggle'));
    await waitFor(() => {
      const last = calls[calls.length - 1] ?? '';
      expect(last).toContain('category=cron_report');
      expect(last).toContain('projectName=Beta');
      expect(last).toContain('starredOnly=true');
    });
    expect(screen.getByTestId('work-reports-filter-badge').textContent).toBe('4');

    // Clear filters removes active facets.
    fireEvent.click(screen.getByTestId('work-reports-clear-filters'));
    expect(screen.queryByTestId('work-reports-clear-filters')).toBeNull();
    expect(screen.queryByTestId('work-reports-filter-badge')).toBeNull();

    // Debounced search query sends q=backup.
    fireEvent.input(screen.getByTestId('work-reports-search'), { target: { value: 'backup' } });
    await waitFor(() => {
      expect(calls.some((u) => u.includes('q=backup'))).toBe(true);
    }, { timeout: 1500 });
  });

  it('shows neutral group-scope selector when groups exist and isolates read-only viewer reports', async () => {
    const ownerReport = makeReport();
    const viewerReport = makeViewerReport();
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return jsonResponse({
        items: [ownerReport, viewerReport],
        total: 2,
        page: 1,
        pageSize: 20,
        counts: makeCounts(),
        groups: [{ groupId: 'grp_ops', groupName: 'Ops Team', count: 1 }],
      } satisfies WorkReportListResponse);
    }));

    render(<WorkReportsView onClose={vi.fn()} onJumpToSession={vi.fn()} onOpenCloudDoc={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId('work-reports-scope-bar')).toBeTruthy();
    });
    expect(screen.getByTestId('work-reports-scope-group-grp_ops').textContent).toContain('Ops Team');

    // Viewer card shows owner badge and hides owner-only action buttons.
    expect(screen.getByTestId('work-report-owner-badge-wr_viewer').textContent).toContain('Bob');
    expect(screen.queryByTestId('work-report-read-btn-wr_viewer')).toBeNull();
    expect(screen.queryByTestId('work-report-star-btn-wr_viewer')).toBeNull();
    expect(screen.queryByTestId('work-report-jump-btn-wr_viewer')).toBeNull();

    // Switch to group scope and wait for reload to finish.
    fireEvent.click(screen.getByTestId('work-reports-scope-group-grp_ops'));
    await waitFor(() => {
      expect(calls.some((u) => u.includes('scope=group') && u.includes('groupId=grp_ops'))).toBe(true);
    });

    // Open viewer report in drawer: read-only, no note editor / delete / reply box.
    fireEvent.click(await screen.findByTestId('work-report-card-wr_viewer'));
    const drawer = screen.getByTestId('work-report-detail-drawer');
    expect(drawer.classList.contains('is-open')).toBe(true);
    expect(screen.getByTestId('work-report-readonly-hint')).toBeTruthy();
    expect(screen.queryByTestId('work-report-note-section')).toBeNull();
    expect(screen.queryByTestId('work-report-reply-footer')).toBeNull();
    expect(screen.queryByTestId('work-report-drawer-delete')).toBeNull();
    expect(screen.queryByTestId('work-report-drawer-toggle-read')).toBeNull();
    // Single-report Markdown export stays available for viewers and sends scope=all with Bearer auth.
    configureApiKey('native-token-123');
    const exportCalls: Array<{ url: string; auth: string | null; credentials: RequestCredentials | undefined }> = [];
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/export?')) {
        const hdrs = new Headers(init?.headers);
        exportCalls.push({ url, auth: hdrs.get('Authorization'), credentials: init?.credentials });
        return new Response('# Shared nightly report\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': 'attachment; filename="shared.md"',
          },
        });
      }
      return origFetch(input, init);
    }));
    fireEvent.click(screen.getByTestId('work-report-drawer-export-md'));
    await waitFor(() => {
      expect(exportCalls).toHaveLength(1);
    });
    expect(exportCalls[0]!.url).toContain(`${WORK_REPORTS_API_PATH}/export?format=markdown`);
    expect(exportCalls[0]!.url).toContain('scope=all');
    expect(exportCalls[0]!.url).toContain('ids=wr_viewer');
    expect(exportCalls[0]!.auth).toBe('Bearer native-token-123');
    expect(exportCalls[0]!.credentials).toBe('omit');
  });

  it('supports detail 4-section view, deliverable open/XSS guard, note save, Phase 2 reply, delete confirm, and Phase 3 digest/export', async () => {
    const ownerReport = makeReport();
    const noOriginReport = makeReport({
      id: 'wr_noorigin',
      title: 'Digest without origin',
      serverId: null,
      sessionName: null,
    });
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    const windowOpenMock = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onOpenCloudDoc = vi.fn();
    const onJumpToSession = vi.fn();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      fetchCalls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });

      if (url.includes('/digest') && method === 'POST') {
        return jsonResponse({
          report: makeReport({ id: 'wr_digest', title: 'Daily Digest', category: WORK_REPORT_CATEGORIES.DIGEST }),
          created: true,
          sourceCount: 3,
        }, 201);
      }
      if (url.includes('/export-cloud-doc') && method === 'POST') {
        return jsonResponse({
          docId: 'cdoc_exp_1',
          name: 'Work Reports 2026-12-28.md',
          mimeType: 'text/markdown',
          sizeBytes: 512,
          reportCount: 2,
        }, 201);
      }
      if (url.includes('/batch-read') && method === 'POST') {
        return jsonResponse({ updatedCount: 1 });
      }
      if (url.includes('/session/send') && method === 'POST') {
        return jsonResponse({ ok: true });
      }
      if (url.includes(`${WORK_REPORTS_API_PATH}/wr_1`) && method === 'PATCH') {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        return jsonResponse({ report: { ...ownerReport, ...parsed } });
      }
      if (url.includes(`${WORK_REPORTS_API_PATH}/wr_1`) && method === 'DELETE') {
        return jsonResponse({ ok: true, deleted: true });
      }
      return jsonResponse({
        items: [ownerReport, noOriginReport],
        total: 2,
        page: 1,
        pageSize: 20,
        counts: makeCounts(),
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    render(
      <WorkReportsView
        onClose={vi.fn()}
        onJumpToSession={onJumpToSession}
        onOpenCloudDoc={onOpenCloudDoc}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('work-report-card-wr_1')).toBeTruthy();
    });

    // Open owner report detail drawer and assert all 4 sections render.
    fireEvent.click(screen.getByTestId('work-report-card-wr_1'));
    expect(screen.getByTestId('work-report-section-summary').textContent).toContain('128/128');
    expect(screen.getByTestId('work-report-section-highlights').textContent).toContain('Zero regressions');
    expect(screen.getByTestId('work-report-section-risks').textContent).toContain('Confirm production window');
    expect(screen.getByTestId('work-report-section-next-steps').textContent).toContain('Roll out canary');

    // Deliverable open & XSS URL guard.
    fireEvent.click(screen.getByTestId('work-report-deliverable-item-di_doc'));
    expect(onOpenCloudDoc).toHaveBeenCalledWith('cdoc_abc');

    fireEvent.click(screen.getByTestId('work-report-deliverable-item-di_url_ok'));
    expect(windowOpenMock).toHaveBeenCalledWith('https://example.com/report', '_blank', 'noopener,noreferrer');

    expect((screen.getByTestId('work-report-deliverable-item-di_url_bad') as HTMLButtonElement).disabled).toBe(true);

    // Save personal note.
    fireEvent.input(screen.getByTestId('work-report-note-input'), { target: { value: 'Approved by owner' } });
    fireEvent.click(screen.getByTestId('work-report-note-save'));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/wr_1') && c.body?.includes('Approved by owner'))).toBe(true);
    });

    // Phase 2 direct reply to origin session.
    fireEvent.input(screen.getByTestId('work-report-reply-input'), { target: { value: 'Proceed with rollout' } });
    fireEvent.click(screen.getByTestId('work-report-reply-send'));
    await waitFor(() => {
      const sendCall = fetchCalls.find((c) => c.method === 'POST' && c.url.includes('/api/server/srv-1/session/send'));
      expect(sendCall).toBeTruthy();
      expect(sendCall!.body).toContain('deck_alpha_brain');
      expect(sendCall!.body).toContain('Deploy approval needed');
      expect(sendCall!.body).toContain('Proceed with rollout');
    });

    // Two-click delete confirm.
    fireEvent.click(screen.getByTestId('work-report-drawer-delete'));
    expect(fetchCalls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByTestId('work-report-drawer-delete'));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'DELETE' && c.url.endsWith('/wr_1'))).toBe(true);
    });

    // Missing origin session hides direct reply input gracefully.
    fireEvent.click(screen.getByTestId('work-report-card-wr_noorigin'));
    expect(screen.queryByTestId('work-report-reply-input')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('work-report-detail-drawer').getAttribute('aria-hidden')).toBe('true');

    // Phase 3: More menu hosts Daily digest, authenticated Markdown export, and Cloud Doc export.
    configureApiKey('native-token-bulk');
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    const bulkExportBtn = screen.getByTestId('work-reports-export-md');
    fireEvent.click(bulkExportBtn);
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'GET' && c.url.includes(`${WORK_REPORTS_API_PATH}/export?format=markdown`))).toBe(true);
    });

    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(screen.getByTestId('work-reports-digest-daily'));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'POST' && c.url.includes('/digest') && c.body?.includes('"period":"daily"'))).toBe(true);
    });

    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(screen.getByTestId('work-reports-export-cloud-doc'));
    await waitFor(() => {
      expect(screen.getByTestId('work-reports-open-cloud-doc')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-reports-open-cloud-doc'));
    expect(onOpenCloudDoc).toHaveBeenCalledWith('cdoc_exp_1');
  });

  it('closes overlay when opening local file deliverables from card or drawer so preview is visible', async () => {
    const localReport = makeReport({
      id: 'wr_local',
      linkedDeliverables: [
        {
          ...makeReport().linkedDeliverables[0]!,
          items: [
            {
              id: 'di_local_file',
              kind: 'local_file',
              name: 'output.mp4',
              serverId: 'srv-1',
              targetPath: '/tmp/output.mp4',
            },
          ],
        },
      ],
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      items: [localReport],
      total: 1,
      page: 1,
      pageSize: 20,
      counts: makeCounts(),
      groups: [],
    } satisfies WorkReportListResponse)));

    const onClose = vi.fn();
    const openEvents: unknown[] = [];
    const unsubscribe = subscribeDeliverableOpenRemote((req) => openEvents.push(req));
    try {
      render(<WorkReportsView onClose={onClose} />);
      fireEvent.click(await screen.findByTestId('work-report-card-del-chip-di_local_file'));
      expect(openEvents).toHaveLength(1);
      expect(onClose).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId('work-report-card-wr_local'));
      fireEvent.click(screen.getByTestId('work-report-deliverable-item-di_local_file'));
      expect(openEvents).toHaveLength(2);
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('isolates per-report drafts against delayed reply responses and keeps unsent reply draft when saving note', async () => {
    const reportA = makeReport({ id: 'wr_a', title: 'Report A', userNote: 'Initial A' });
    const reportB = makeReport({ id: 'wr_b', title: 'Report B', userNote: 'Initial B' });
    let resolveReplyA!: (res: Response) => void;
    const replyADeferred = new Promise<Response>((resolve) => {
      resolveReplyA = resolve;
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/session/send') && method === 'POST') {
        return replyADeferred;
      }
      if (url.includes(`${WORK_REPORTS_API_PATH}/wr_a`) && method === 'PATCH') {
        return jsonResponse({ report: { ...reportA, userNote: 'A-note-after-reply' } });
      }
      if (url.includes(`${WORK_REPORTS_API_PATH}/wr_b`) && method === 'PATCH') {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        return jsonResponse({ report: { ...reportB, ...parsed } });
      }
      return jsonResponse({
        items: [reportA, reportB],
        total: 2,
        page: 1,
        pageSize: 20,
        counts: makeCounts(),
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    render(<WorkReportsView onClose={vi.fn()} />);
    await screen.findByTestId('work-report-card-wr_a');

    // Start delayed reply on report A.
    fireEvent.click(screen.getByTestId('work-report-card-wr_a'));
    fireEvent.input(screen.getByTestId('work-report-reply-input'), { target: { value: 'Reply to A' } });
    fireEvent.click(screen.getByTestId('work-report-reply-send'));

    // Close A, open B, type both note draft and unsent reply draft.
    fireEvent.click(screen.getByTestId('work-report-drawer-close'));
    fireEvent.click(screen.getByTestId('work-report-card-wr_b'));
    fireEvent.input(screen.getByTestId('work-report-note-input'), { target: { value: 'Note for B' } });
    fireEvent.input(screen.getByTestId('work-report-reply-input'), { target: { value: 'Draft reply B' } });

    // Resolve A's delayed reply AFTER B is active.
    await act(async () => {
      resolveReplyA(jsonResponse({ ok: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect((screen.getByTestId('work-report-note-input') as HTMLTextAreaElement).value).toBe('Note for B');
    expect((screen.getByTestId('work-report-reply-input') as HTMLTextAreaElement).value).toBe('Draft reply B');

    // Saving B's note must NOT wipe B's unsent reply draft.
    fireEvent.click(screen.getByTestId('work-report-note-save'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-note-save').hasAttribute('disabled')).toBe(true);
    });
    expect((screen.getByTestId('work-report-reply-input') as HTMLTextAreaElement).value).toBe('Draft reply B');
  });

  it('matches todayDone KPI filter strictly to success and partial outcomes (excludes same-day failed)', async () => {
    const now = Date.now();
    const okRow = makeReport({ id: 'wr_ok', title: 'Today Success', outcome: WORK_REPORT_OUTCOMES.SUCCESS, reportedAt: now - 10_000 });
    const partialRow = makeReport({ id: 'wr_part', title: 'Today Partial', outcome: WORK_REPORT_OUTCOMES.PARTIAL, reportedAt: now - 5_000 });
    const failedRow = makeReport({ id: 'wr_fail', title: 'Today Failed', outcome: WORK_REPORT_OUTCOMES.FAILED, reportedAt: now - 1_000 });
    const urls: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('outcome=success')) {
        return jsonResponse({ items: [okRow], total: 1, page: 1, pageSize: 20, counts: makeCounts(), groups: [] });
      }
      if (url.includes('outcome=partial')) {
        return jsonResponse({ items: [partialRow], total: 1, page: 1, pageSize: 20, counts: makeCounts(), groups: [] });
      }
      return jsonResponse({
        items: [failedRow, partialRow, okRow],
        total: 3,
        page: 1,
        pageSize: 20,
        counts: makeCounts({ todayDone: 2 }),
        groups: [],
      });
    }));

    render(<WorkReportsView onClose={vi.fn()} />);
    await screen.findByTestId('work-report-card-wr_fail');

    fireEvent.click(screen.getByTestId('work-reports-kpi-todayDone'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-card-wr_part')).toBeTruthy();
      expect(screen.getByTestId('work-report-card-wr_ok')).toBeTruthy();
      expect(screen.queryByTestId('work-report-card-wr_fail')).toBeNull();
    });
    expect(urls.some((u) => u.includes('outcome=success') && u.includes('fromTs='))).toBe(true);
    expect(urls.some((u) => u.includes('outcome=partial') && u.includes('fromTs='))).toBe(true);
  });

  it('paginates todayDone accurately at page 6 (120 items) with constant pageSize and exports up to 200 ids', async () => {
    const now = Date.now();
    const successRows = Array.from({ length: 120 }, (_, i) => makeReport({
      id: `wr_s_${String(i).padStart(3, '0')}`,
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
      reportedAt: now - i * 1000,
    }));
    const seenPageSizes: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const outcome = url.searchParams.get('outcome');
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? '20');
      seenPageSizes.push(pageSize);
      const source = outcome === 'success' ? successRows : [];
      const offset = (page - 1) * pageSize;
      return jsonResponse({
        items: source.slice(offset, offset + pageSize),
        total: source.length,
        page,
        pageSize,
        counts: makeCounts({ todayDone: 120 }),
        groups: [],
      });
    }));

    const page6 = await listTodayDoneWorkReports({}, 6, 20);
    expect(page6.total).toBe(120);
    expect(page6.items).toHaveLength(20);
    expect(page6.items[0]!.id).toBe('wr_s_100');
    expect(page6.items[19]!.id).toBe('wr_s_119');
    expect(new Set(seenPageSizes)).toEqual(new Set([100]));

    // 140 success + 100 partial -> export returns full 200 ids (never capped at 100)
    const expSuccess = Array.from({ length: 140 }, (_, i) => makeReport({
      id: `wr_es_${String(i).padStart(3, '0')}`,
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
      reportedAt: now - i * 2000,
    }));
    const expPartial = Array.from({ length: 100 }, (_, i) => makeReport({
      id: `wr_ep_${String(i).padStart(3, '0')}`,
      outcome: WORK_REPORT_OUTCOMES.PARTIAL,
      reportedAt: now - (i * 2000 + 1000),
    }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      const outcome = url.searchParams.get('outcome');
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? '20');
      const source = outcome === 'success' ? expSuccess : expPartial;
      const offset = (page - 1) * pageSize;
      return jsonResponse({
        items: source.slice(offset, offset + pageSize),
        total: source.length,
        page,
        pageSize,
        counts: makeCounts({ todayDone: 240 }),
        groups: [],
      });
    }));

    const exportIds = await listTodayDoneWorkReportIdsForExport({}, 200);
    expect(exportIds).toHaveLength(200);
    expect(new Set(exportIds).size).toBe(200);
    expect(exportIds[0]).toBe('wr_es_000');
    expect(exportIds[1]).toBe('wr_ep_000');
  });

  it('blocks empty todayDone exports and splits todayDone batch-read strictly into success/partial with partial-failure handling', async () => {
    const failedRow = makeReport({
      id: 'wr_only_fail',
      outcome: WORK_REPORT_OUTCOMES.FAILED,
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
    });
    const exportRequests: string[] = [];
    const batchReadBodies: Array<Record<string, unknown>> = [];
    let partialBatchShouldFail = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/export?') || url.includes('/export-cloud-doc')) {
        exportRequests.push(url);
        return jsonResponse({ docId: 'unexpected' });
      }
      if (url.includes('/batch-read') && method === 'POST') {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        batchReadBodies.push(parsed);
        const f = parsed.filter as Record<string, unknown> | undefined;
        if (partialBatchShouldFail && f?.outcome === 'partial') {
          return jsonResponse({ error: 'partial_failed' }, 500);
        }
        return jsonResponse({ updatedCount: 3 });
      }
      if (url.includes('outcome=success') || url.includes('outcome=partial')) {
        return jsonResponse({ items: [], total: 0, page: 1, pageSize: 20, counts: makeCounts({ unread: 1, todayDone: 0 }), groups: [] });
      }
      return jsonResponse({ items: [failedRow], total: 1, page: 1, pageSize: 20, counts: makeCounts({ unread: 1, todayDone: 0 }), groups: [] });
    }));

    render(<WorkReportsView onClose={vi.fn()} />);
    await screen.findByTestId('work-report-card-wr_only_fail');

    fireEvent.click(screen.getByTestId('work-reports-kpi-todayDone'));
    await waitFor(() => {
      expect(screen.getByTestId('work-reports-empty')).toBeTruthy();
    });

    // Empty todayDone must NOT call either export endpoint (otherwise server dumps full history).
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(screen.getByTestId('work-reports-export-md'));
    await waitFor(() => {
      expect(screen.getByTestId('work-reports-notice').textContent).toContain('No work reports match');
    });
    expect(exportRequests).toHaveLength(0);

    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(screen.getByTestId('work-reports-export-cloud-doc'));
    await waitFor(() => {
      expect(screen.getByTestId('work-reports-notice').textContent).toContain('No work reports match');
    });
    expect(exportRequests).toHaveLength(0);

    // Batch-read under todayDone sends separate success & partial requests (never bare fromTs),
    // and reports partial failure honestly while preserving fulfilled updatedCount.
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(screen.getByTestId('work-reports-batch-read'));
    await waitFor(() => {
      expect(batchReadBodies).toHaveLength(2);
    });
    const outcomes = batchReadBodies.map((b) => (b.filter as Record<string, unknown> | undefined)?.outcome).sort();
    expect(outcomes).toEqual(['partial', 'success']);
    await waitFor(() => {
      const noticeText = screen.getByTestId('work-reports-notice').textContent ?? '';
      expect(noticeText).toContain('3');
      expect(screen.getByTestId('work-reports-notice').classList.contains('is-error')).toBe(true);
    });
  });

  it('aborts todayDone export when account scope changes while resolving ids', async () => {
    setWorkReportsAuthScope({ userId: 'u1', baseUrl: 'http://localhost' });
    let resolveIds!: (res: Response) => void;
    const exportRequests: string[] = [];
    let isExportResolvePhase = false;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/export?') || url.includes('/export-cloud-doc')) {
        exportRequests.push(url);
        return jsonResponse({ docId: 'should-not-run' });
      }
      if (isExportResolvePhase && (url.includes('outcome=success') || url.includes('outcome=partial'))) {
        return new Promise<Response>((resolve) => {
          resolveIds = resolve;
        });
      }
      if (url.includes('outcome=success')) {
        return jsonResponse({ items: [makeReport({ id: 'wr_exp_1', outcome: WORK_REPORT_OUTCOMES.SUCCESS })], total: 1, page: 1, pageSize: 20, counts: makeCounts(), groups: [] });
      }
      if (url.includes('outcome=partial')) {
        return jsonResponse({ items: [], total: 0, page: 1, pageSize: 20, counts: makeCounts(), groups: [] });
      }
      return jsonResponse({ items: [makeReport({ id: 'wr_exp_1' })], total: 1, page: 1, pageSize: 20, counts: makeCounts(), groups: [] });
    }));

    render(<WorkReportsView onClose={vi.fn()} />);
    await screen.findByTestId('work-report-card-wr_exp_1');
    fireEvent.click(screen.getByTestId('work-reports-kpi-todayDone'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-card-wr_exp_1')).toBeTruthy();
    });

    isExportResolvePhase = true;
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(screen.getByTestId('work-reports-export-md'));
    // Switch account while export IDs are still resolving.
    setWorkReportsAuthScope({ userId: 'u2', baseUrl: 'http://localhost' });
    await act(async () => {
      resolveIds?.(jsonResponse({ items: [makeReport({ id: 'wr_exp_1' })], total: 1, page: 1, pageSize: 100, counts: makeCounts(), groups: [] }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(exportRequests).toHaveLength(0);
  });

  it('drops stale in-flight mine responses so they never overwrite a new account badge or newer list', async () => {
    setWorkReportsAuthScope({ userId: 'u1', baseUrl: 'http://localhost' });
    let resolveStale!: (res: Response) => void;
    const stalePromise = new Promise<Response>((resolve) => {
      resolveStale = resolve;
    });

    vi.stubGlobal('fetch', vi.fn(async () => stalePromise));

    const { unmount } = render(<WorkReportsView onClose={vi.fn()} />);
    // Account switch + unmount while old `mine` request is still in flight.
    setWorkReportsAuthScope({ userId: 'u2', baseUrl: 'http://localhost' });
    unmount();

    await act(async () => {
      resolveStale(jsonResponse({
        items: [makeReport({ id: 'wr_stale' })],
        total: 1,
        page: 1,
        pageSize: 20,
        counts: makeCounts({ unread: 99, needsDecision: 42 }),
        groups: [],
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getWorkReportsBadgeState().unread).toBe(0);
    expect(getWorkReportsBadgeState().needsDecision).toBe(0);
  });

  it('renders empty and error states with retry recovery', async () => {
    let attempt = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ error: 'server_down' }, 500);
      }
      return jsonResponse({
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        counts: makeCounts({ total: 0, unread: 0, needsDecision: 0, todayDone: 0, failedOrAttention: 0, byProject: [] }),
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    render(<WorkReportsView onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId('work-reports-error')).toBeTruthy();
    });
    fireEvent.click(screen.getByText('Retry'));
    await waitFor(() => {
      expect(screen.getByTestId('work-reports-empty')).toBeTruthy();
    });
  });

  it('delegates downloadWorkReportsMarkdown to lazily imported saveBlobViaDownloadAnchor', async () => {
    saveBlobViaDownloadAnchorMock.mockReset();
    const createObjectURL = vi.fn(() => 'blob:work-report-test');
    vi.stubGlobal('URL', { ...URL, createObjectURL });
    const markdown = '# Daily Report\n\nAll green.';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(markdown, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown;charset=utf-8',
        'Content-Disposition': 'attachment; filename="daily/report:2026?.md"',
      },
    })));

    const result = await downloadWorkReportsMarkdown({ ids: ['wr_1'] });

    expect(result).toEqual({
      filename: 'daily-report-2026-.md',
      content: markdown,
    });
    expect(saveBlobViaDownloadAnchorMock).toHaveBeenCalledOnce();
    const [blob, fileName] = saveBlobViaDownloadAnchorMock.mock.calls[0] as [Blob, string];
    expect(fileName).toBe('daily-report-2026-.md');
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('text/markdown;charset=utf-8');
    expect(await new Promise<string>((resolveBlob, rejectBlob) => {
      const reader = new FileReader();
      reader.onload = () => resolveBlob(String(reader.result ?? ''));
      reader.onerror = () => rejectBlob(reader.error ?? new Error('blob_read_failed'));
      reader.readAsText(blob);
    })).toBe(markdown);
    expect(createObjectURL).not.toHaveBeenCalled();

    // When URL.createObjectURL is unavailable (e.g. headless/SSR), skip download without throwing.
    saveBlobViaDownloadAnchorMock.mockReset();
    vi.stubGlobal('URL', { ...URL, createObjectURL: undefined });
    const skipped = await downloadWorkReportsMarkdown({ ids: ['wr_1'], filename: 'fallback.md' });
    expect(skipped.content).toBe(markdown);
    expect(saveBlobViaDownloadAnchorMock).not.toHaveBeenCalled();

    // Guard against static top-level @capacitor/core or browser-download.js imports in work-reports.ts.
    const apiSource = readFileSync(resolve(__dirname, '../src/api/work-reports.ts'), 'utf8');
    expect(apiSource).not.toMatch(/^\s*import\b[^;]*['"](?:@capacitor\/core|\.\.\/browser-download(?:\.js)?)['"]/m);
    expect(apiSource).not.toMatch(/URL\.createObjectURL\s*\(/);
  });

  it('keeps header single-row without duplicate h1, layers Escape across More menu/drawer/overlay, sanitizes deck_* origins, jumps on origin click, and auto-marks unread owner reports read without touching viewer reports', async () => {
    const encodedOwner = makeReport({
      id: 'wr_enc',
      title: 'Encoded Origin Report',
      serverName: 'k1-srv',
      projectName: null,
      sessionLabel: null,
      sessionName: 'deck_u5bf9_u63a5_brain',
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
    });
    const subOrigin = makeReport({
      id: 'wr_sub',
      title: 'Sub Origin Report',
      serverName: 'mini',
      projectName: null,
      sessionLabel: null,
      sessionName: 'deck_sub_xyz123',
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ,
    });
    const viewerUnread = makeViewerReport({
      id: 'wr_v_unread',
      title: 'Viewer Unread',
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
    });

    const patchCalls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PATCH') {
        const body = typeof init?.body === 'string' ? init.body : '';
        patchCalls.push({ url, body });
        return jsonResponse({ report: { ...encodedOwner, reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ } });
      }
      return jsonResponse({
        items: [encodedOwner, subOrigin, viewerUnread],
        total: 3,
        page: 1,
        pageSize: 20,
        counts: makeCounts({ unread: 1 }),
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    const onClose = vi.fn();
    const onJumpToSession = vi.fn();
    const onSwitchToTaskMode = vi.fn();
    render(
      <WorkReportsView
        onClose={onClose}
        onJumpToSession={onJumpToSession}
        onSwitchToTaskMode={onSwitchToTaskMode}
      />,
    );

    await screen.findByTestId('work-report-card-wr_enc');

    // No duplicate <h1> title beside the Reports tab.
    expect(document.querySelector('h1.work-reports-title')).toBeNull();
    // Optional Task Mode button wired cleanly.
    fireEvent.click(screen.getByTestId('work-reports-switch-task-mode'));
    expect(onSwitchToTaskMode).toHaveBeenCalledTimes(1);

    // Readable origin formatting: decodes deck_u5bf9_u63a5_brain -> 对接 · k1-srv, omits deck_sub_*.
    const encOriginBtn = screen.getByTestId('work-report-origin-btn-wr_enc');
    expect(encOriginBtn.textContent).toBe('对接 · k1-srv');
    expect(encOriginBtn.textContent).not.toContain('deck_');
    const subCard = screen.getByTestId('work-report-card-wr_sub');
    expect(subCard.textContent).toContain('mini');
    expect(subCard.textContent).not.toContain('deck_sub_');

    // Clicking origin pill jumps directly to session without opening detail drawer.
    fireEvent.click(encOriginBtn);
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_u5bf9_u63a5_brain', 'Encoded Origin Report');
    expect(screen.getByTestId('work-report-detail-drawer').getAttribute('aria-hidden')).toBe('true');

    // Escape layering: More menu -> closes menu only (NOT overlay).
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    expect(screen.getByTestId('work-reports-more-menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('work-reports-more-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Opening unread owner report auto-marks it read via non-blocking PATCH.
    fireEvent.click(screen.getByTestId('work-report-card-wr_enc'));
    await waitFor(() => {
      expect(patchCalls.some((c) => c.url.endsWith('/wr_enc') && c.body.includes('"reviewStatus":"read"'))).toBe(true);
    });
    // Drawer open -> Escape closes drawer first (NOT overlay).
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('work-report-detail-drawer').getAttribute('aria-hidden')).toBe('true');
    expect(onClose).not.toHaveBeenCalled();

    // Opening read-only viewer report MUST NOT trigger auto-mark-read PATCH.
    const countBeforeViewer = patchCalls.length;
    fireEvent.click(screen.getByTestId('work-report-card-wr_v_unread'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(patchCalls).toHaveLength(countBeforeViewer);
    fireEvent.keyDown(document, { key: 'Escape' });

    // With menu and drawer closed, Escape closes the overlay.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports More menu keyboard navigation/focus restore, decodes variable-length Unicode project keys, keeps opaque jump fallback, and auto-marks generated digest read', async () => {
    const greekKey = `deck_${sanitizeProjectName('αβ')}_brain`;
    const astralKey = `deck_${sanitizeProjectName('𠮷')}_brain`;
    const greekReport = makeReport({
      id: 'wr_greek',
      title: 'Greek Project',
      serverName: 'mini',
      projectName: null,
      sessionLabel: null,
      sessionName: greekKey,
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ,
    });
    const astralReport = makeReport({
      id: 'wr_astral',
      title: 'Astral Project',
      serverName: 'mini',
      projectName: null,
      sessionLabel: null,
      sessionName: astralKey,
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ,
    });
    const opaqueReport = makeReport({
      id: 'wr_opaque',
      title: 'Opaque Sub Session',
      serverName: null,
      projectName: null,
      sessionLabel: null,
      sessionName: 'deck_sub_opaque123',
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ,
    });
    const digestReport = makeReport({
      id: 'wr_digest_new',
      title: 'Daily Digest',
      reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD,
      category: 'digest',
    });

    const patchCalls: Array<{ url: string; body: string }> = [];
    let resolvePatch!: (res: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => { resolvePatch = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/digest') && method === 'POST') {
        return jsonResponse({ report: digestReport, sourceCount: 3 });
      }
      if (method === 'PATCH' && url.endsWith('/wr_digest_new')) {
        patchCalls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
        return patchPromise;
      }
      return jsonResponse({
        items: [greekReport, astralReport, opaqueReport],
        total: 3,
        page: 1,
        pageSize: 20,
        counts: makeCounts({ unread: 0 }),
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    const onClose = vi.fn();
    const onJumpToSession = vi.fn();
    render(<WorkReportsView onClose={onClose} onJumpToSession={onJumpToSession} />);
    await screen.findByTestId('work-report-card-wr_greek');

    // Variable-length Unicode keys from sanitizeProjectName decode cleanly.
    expect(screen.getByTestId('work-report-origin-btn-wr_greek').textContent).toBe('αβ · mini');
    expect(screen.getByTestId('work-report-origin-btn-wr_astral').textContent).toBe('𠮷 · mini');

    // Opaque deck_sub_* with zero display labels still keeps a clickable localized jump button.
    const opaqueBtn = screen.getByTestId('work-report-origin-btn-wr_opaque');
    expect(opaqueBtn.textContent).not.toContain('deck_sub_');
    expect(opaqueBtn.textContent?.trim().length).toBeGreaterThan(0);
    fireEvent.click(opaqueBtn);
    expect(onJumpToSession).toHaveBeenCalledWith('srv-1', 'deck_sub_opaque123', 'Opaque Sub Session');
    expect(screen.getByTestId('work-report-detail-drawer').getAttribute('aria-hidden')).toBe('true');

    // Keyboard open on More menu skips disabled batch-read item (counts.unread === 0),
    // navigates with ArrowDown/ArrowUp/Home/End, and Escape closes menu + restores trigger focus.
    const moreBtn = screen.getByTestId('work-reports-more-btn');
    moreBtn.focus();
    fireEvent.keyDown(moreBtn, { key: 'ArrowDown' });
    const menu = await screen.findByTestId('work-reports-more-menu');
    expect(document.activeElement).toBe(screen.getByTestId('work-reports-digest-daily'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('work-reports-digest-weekly'));
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByTestId('work-reports-export-cloud-doc'));
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByTestId('work-reports-digest-daily'));
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByTestId('work-reports-export-cloud-doc'));
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('work-reports-more-menu')).toBeNull();
    expect(document.activeElement).toBe(moreBtn);
    expect(onClose).not.toHaveBeenCalled();

    // Generating an unread owner digest opens the drawer immediately AND fires auto-mark-read PATCH.
    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByTestId('work-reports-digest-daily'));
    await waitFor(() => {
      expect(screen.getByTestId('work-report-detail-drawer').classList.contains('is-open')).toBe(true);
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]!.body).toContain('"reviewStatus":"read"');
    });
    await act(async () => {
      resolvePatch(jsonResponse({ report: { ...digestReport, reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ } }));
      await Promise.resolve();
    });
  });

  it('filters by server across list, todayDone, batch-read, export, and digest, handles missing byServer and fallback options, and ships all 7 locales', async () => {
    const locales = [enLocale, zhCNLocale, zhTWLocale, esLocale, ruLocale, jaLocale, koLocale];
    for (const loc of locales) {
      const wr = (loc as { workReports?: Record<string, unknown> }).workReports;
      expect(typeof wr?.filterServer === 'string' && wr.filterServer.trim().length > 0).toBe(true);
      expect(typeof wr?.allServers === 'string' && wr.allServers.trim().length > 0).toBe(true);
      expect(typeof wr?.historicalServerOption === 'string' && wr.historicalServerOption.includes('{{name}}') && wr.historicalServerOption.includes('{{count}}')).toBe(true);
    }

    const r1 = makeReport({ id: 'wr_s1', serverId: 'srv-1', serverName: 'Server One', title: 'S1 Report', reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD });
    const r2 = makeReport({ id: 'wr_s2', serverId: 'srv-2', serverName: 'Server Two', title: 'S2 Report', reviewStatus: WORK_REPORT_REVIEW_STATUSES.UNREAD });

    const listUrls: string[] = [];
    const batchBodies: Array<Record<string, unknown>> = [];
    const digestBodies: Array<Record<string, unknown>> = [];
    const exportUrls: string[] = [];
    const cloudDocBodies: Array<Record<string, unknown>> = [];
    let omitByServer = false;
    let dropSrv2FromCounts = false;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/batch-read') && method === 'POST') {
        batchBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ updatedCount: 1 });
      }
      if (url.includes('/digest') && method === 'POST') {
        digestBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ report: r2, sourceCount: 1 });
      }
      if (url.includes('/export-cloud-doc') && method === 'POST') {
        cloudDocBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ docId: 'cdoc_srv2', name: 'out.md', mimeType: 'text/markdown', sizeBytes: 12, reportCount: 1 }, 201);
      }
      if (url.includes('/export')) {
        exportUrls.push(url);
        return new Response('# md', { status: 200, headers: { 'content-type': 'text/markdown' } });
      }
      listUrls.push(url);
      const byServer = omitByServer
        ? undefined
        : dropSrv2FromCounts
          ? [{ serverId: 'srv-1', serverName: 'Server One', count: 1 }]
          : [
              { serverId: 'srv-1', serverName: 'Server One', count: 3 },
              { serverId: 'srv-2', serverName: '  ', count: 2 },
              { serverId: 'srv-live-dup', serverName: 'Retired Server', count: 1 },
              { serverId: makeHistoricalServerFilterKey('Retired Server'), serverName: 'Retired Server', count: 1 },
            ];
      const counts = makeCounts({
        unread: 2,
        ...(byServer !== undefined ? { byServer } : {}),
      });
      if (omitByServer) {
        delete (counts as Partial<WorkReportListResponse['counts']>).byServer;
      }
      return jsonResponse({
        items: [r1, r2],
        total: 2,
        page: 1,
        pageSize: 20,
        counts,
        groups: [],
      } satisfies WorkReportListResponse);
    }));

    render(<WorkReportsView onClose={vi.fn()} />);
    await screen.findByTestId('work-report-card-wr_s1');

    // Open filter panel and verify options (blank serverName falls back to serverId).
    fireEvent.click(screen.getByTestId('work-reports-filter-toggle'));
    const serverSelect = await screen.findByTestId('work-reports-server-select') as HTMLSelectElement;
    expect([...serverSelect.options].map((o) => [o.value, o.textContent])).toEqual([
      ['', 'All servers'],
      ['srv-1', 'Server One (3)'],
      ['srv-2', 'srv-2 (2)'],
      ['srv-live-dup', 'Retired Server (1)'],
      [makeHistoricalServerFilterKey('Retired Server'), 'Retired Server (Deleted) (1)'],
    ]);

    // Select srv-2 and combine with projectName + category + todayDoneOnly.
    fireEvent.change(serverSelect, { target: { value: 'srv-2' } });
    fireEvent.change(screen.getByTestId('work-reports-project-select'), { target: { value: 'Alpha' } });
    fireEvent.change(screen.getByTestId('work-reports-category-select'), { target: { value: WORK_REPORT_CATEGORIES.TASK_RESULT } });
    fireEvent.click(screen.getByTestId('work-reports-kpi-todayDone'));

    await waitFor(() => {
      const lastTwo = listUrls.slice(-2);
      expect(lastTwo.length).toBe(2);
      expect(lastTwo.every((u) => u.includes('serverId=srv-2') && u.includes('projectName=Alpha') && u.includes('category=task_result'))).toBe(true);
      expect(lastTwo.some((u) => u.includes('outcome=success')) && lastTwo.some((u) => u.includes('outcome=partial'))).toBe(true);
    });
    expect(screen.getByTestId('work-reports-filter-badge').textContent).toBe('4');

    // While todayDoneOnly stays ON with all 4 filters active:
    // 1. batch-read splits into two requests (success + partial), both keeping serverId/projectName/category/fromTs.
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(await screen.findByTestId('work-reports-batch-read'));
    await waitFor(() => {
      expect(batchBodies).toHaveLength(2);
    });
    expect(batchBodies.map((b) => (b.filter as Record<string, unknown>).outcome).sort()).toEqual(['partial', 'success']);
    for (const b of batchBodies) {
      expect(b.filter).toMatchObject({
        serverId: 'srv-2',
        projectName: 'Alpha',
        category: WORK_REPORT_CATEGORIES.TASK_RESULT,
        fromTs: expect.any(Number),
      });
      expect((b.filter as Record<string, unknown>).doneOnly).toBeUndefined();
    }

    // 2. Markdown export keeps full filter (including doneOnly=true) alongside resolved ids.
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(await screen.findByTestId('work-reports-export-md'));
    await waitFor(() => {
      expect(exportUrls).toHaveLength(1);
    });
    expect(exportUrls[0]).toContain('ids=');
    expect(exportUrls[0]).toContain('serverId=srv-2');
    expect(exportUrls[0]).toContain('projectName=Alpha');
    expect(exportUrls[0]).toContain('category=task_result');
    expect(exportUrls[0]).toContain('fromTs=');
    expect(exportUrls[0]).toContain('doneOnly=true');

    // 3. Cloud Doc export keeps full filter (including doneOnly=true) alongside resolved reportIds.
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(await screen.findByTestId('work-reports-export-cloud-doc'));
    await waitFor(() => {
      expect(cloudDocBodies).toHaveLength(1);
    });
    expect(Array.isArray(cloudDocBodies[0]!.reportIds) && (cloudDocBodies[0]!.reportIds as unknown[]).length > 0).toBe(true);
    expect(cloudDocBodies[0]!.filter).toMatchObject({
      serverId: 'srv-2',
      projectName: 'Alpha',
      category: WORK_REPORT_CATEGORIES.TASK_RESULT,
      fromTs: expect.any(Number),
      doneOnly: true,
    });

    // If srv-2 disappears from subsequent counts.byServer, keep a fallback <option>.
    dropSrv2FromCounts = true;
    fireEvent.click(screen.getByTestId('work-reports-kpi-todayDone')); // back to normal list mode
    await waitFor(() => {
      expect(serverSelect.value).toBe('srv-2');
      expect([...serverSelect.options].some((o) => o.value === 'srv-2' && o.textContent === 'srv-2')).toBe(true);
    });

    // Generate Digest carries serverId + projectName.
    fireEvent.click(screen.getByTestId('work-reports-more-btn'));
    fireEvent.click(await screen.findByTestId('work-reports-digest-daily'));
    await waitFor(() => {
      expect(digestBodies).toHaveLength(1);
      expect(digestBodies[0]).toMatchObject({ period: 'daily', serverId: 'srv-2', projectName: 'Alpha' });
    });

    // clearFilters removes serverId and omits it from subsequent list requests.
    const beforeClearLen = listUrls.length;
    fireEvent.click(screen.getByTestId('work-reports-clear-filters'));
    await waitFor(() => {
      expect(serverSelect.value).toBe('');
      expect(listUrls.length).toBeGreaterThan(beforeClearLen);
      expect(listUrls.at(-1)).not.toContain('serverId=');
    });
    expect(screen.queryByTestId('work-reports-filter-badge')).toBeNull();

    // Version skew: older server omitting counts.byServer renders safely with only "All servers".
    cleanup();
    omitByServer = true;
    dropSrv2FromCounts = false;
    render(<WorkReportsView onClose={vi.fn()} />);
    await screen.findByTestId('work-report-card-wr_s1');
    fireEvent.click(screen.getByTestId('work-reports-filter-toggle'));
    const skewedSelect = await screen.findByTestId('work-reports-server-select') as HTMLSelectElement;
    expect([...skewedSelect.options].map((o) => [o.value, o.textContent])).toEqual([['', 'All servers']]);
  });
});
