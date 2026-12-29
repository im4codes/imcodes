/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  WORK_PLANS_API_PATH,
  WORK_PLAN_CADENCES,
  WORK_PLAN_STATUSES,
  type WorkPlanRecord,
} from '@shared/work-plans.js';
import enLocale from '../src/i18n/locales/en.json';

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
const stableUseTranslationResult = { t: stableMockT, i18n: { language: 'en', resolvedLanguage: 'en' } };

vi.mock('react-i18next', () => ({
  useTranslation: () => stableUseTranslationResult,
}));

import { WorkPlanEditorModal } from '../src/components/WorkPlanEditorModal.js';
import { WorkPlanDetailDrawer } from '../src/components/WorkPlanDetailDrawer.js';
import type { WorkPlanSessionOption } from '../src/api/work-plans.js';
import {
  formatWorkPlanTargetReadable,
  workPlanSessionOptionsToCandidates,
} from '../src/util/agent-session-picker.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makePlan(overrides: Partial<WorkPlanRecord> = {}): WorkPlanRecord {
  return {
    id: 'wp_1',
    userId: 'u1',
    ownerUserId: 'u1',
    accessRole: 'owner',
    serverId: 'srv-1',
    serverName: 'Alpha',
    sessionName: 'deck_aip_brain',
    sessionLabel: 'AIP Brain',
    projectName: 'aip',
    projectDir: '/work/aip',
    title: 'Plan 1',
    goal: '',
    cadence: WORK_PLAN_CADENCES.ONE_SHOT,
    status: WORK_PLAN_STATUSES.PROPOSED,
    steps: [],
    stepCounts: { total: 0, pending: 0, inProgress: 0, done: 0, blocked: 0, skipped: 0 },
    deliverableIds: [],
    linkedDeliverables: [],
    tags: [],
    subjectKind: null,
    subjectId: null,
    dedupKey: null,
    starred: false,
    starredAt: null,
    userNote: '',
    feedbackSummary: { reportCount: 0, latestReportId: null, latestReportTitle: null, latestReportOutcome: null, latestReportedAt: null },
    executedAt: null,
    completedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

const SAMPLE_SESSIONS: WorkPlanSessionOption[] = [
  {
    serverId: 'srv-1',
    serverName: 'Alpha',
    sessionName: 'deck_aip_brain',
    sessionLabel: 'deck_aip_brain',
    projectName: 'aip',
    projectDir: '/work/aip',
  },
  {
    serverId: 'srv-1',
    serverName: 'Alpha',
    sessionName: 'deck_aip_w26',
    sessionLabel: 'deck_aip_w26',
    projectName: 'aip',
    projectDir: '/work/aip-w26',
  },
  {
    serverId: 'srv-1',
    serverName: 'Alpha',
    sessionName: 'deck_cd_brain',
    sessionLabel: 'CodeDeck',
    projectName: 'cd',
    projectDir: '/work/cd',
  },
  {
    serverId: 'srv-1',
    serverName: 'Alpha',
    sessionName: 'deck_cd_w1',
    sessionLabel: 'deck_cd_w1',
    projectName: 'cd',
    projectDir: '/work/cd-w1',
  },
  {
    serverId: 'srv-1',
    serverName: 'Alpha',
    sessionName: 'deck_sub_xyz123',
    sessionLabel: 'Helper Sub',
    projectName: 'cd',
    projectDir: '/work/cd',
  },
  {
    serverId: 'srv-2',
    serverName: 'Beta',
    sessionName: 'deck_ops_brain',
    sessionLabel: 'Ops Brain',
    projectName: 'ops',
    projectDir: '/work/ops',
  },
];

describe('Work Plan shared AgentSessionPicker & project auto-follow', () => {
  const submittedBodies: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    submittedBodies.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/quick-collab/candidates')) {
        return jsonResponse({ currentSubs: [], sameServer: [], remoteServers: [] });
      }
      if (url.includes(WORK_PLANS_API_PATH) && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        submittedBodies.push(body);
        return jsonResponse({
          plan: makePlan({
            title: String(body.title ?? 'Plan'),
            serverId: (body.serverId as string | null) ?? null,
            sessionName: (body.sessionName as string | null) ?? null,
            projectName: (body.projectName as string | null) ?? null,
          }),
          created: true,
          updated: true,
        });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('filters legacy deck_*_wN workers, hides sub-sessions by default, and formats readable labels', () => {
    const converted = workPlanSessionOptionsToCandidates(SAMPLE_SESSIONS, 'srv-1', 'deck_aip_brain');
    const allKeys = [
      ...converted.currentSubs,
      ...converted.sameServer,
      ...converted.remoteServers.flatMap((s) => s.sessions),
    ].map((c) => c.sessionKey);

    expect(allKeys).not.toContain('deck_aip_w26');
    expect(allKeys).not.toContain('deck_cd_w1');
    expect(allKeys).toContain('deck_aip_brain');
    expect(allKeys).toContain('deck_cd_brain');
    expect(allKeys).toContain('deck_ops_brain');
    expect(allKeys).toContain('deck_sub_xyz123');

    expect(formatWorkPlanTargetReadable(SAMPLE_SESSIONS[0]!)).toBe('aip · Alpha');
    expect(formatWorkPlanTargetReadable(SAMPLE_SESSIONS[0]!)).not.toContain('deck_');
  });

  it('auto-follows selected conversation project, allows custom override & reset, filters workers, and layers nested Escape', async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();

    render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={SAMPLE_SESSIONS}
        defaultTarget={SAMPLE_SESSIONS[0]!}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );

    // Trigger is a button (NOT a raw <select>) showing readable label
    const trigger = screen.getByTestId('work-plan-editor-target');
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.textContent).toContain('aip · Alpha');
    expect(trigger.textContent).not.toContain('deck_');

    // Project defaults to bound conversation's project (`aip`)
    const projectInput = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(projectInput.value).toBe('aip');

    // Open shared picker modal: legacy workers excluded, sub-sessions hidden behind toggle
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-editor-picker-modal');
    expect(screen.queryByTestId('work-plan-editor-picker-option-srv-1-deck_aip_w26')).toBeNull();
    expect(screen.queryByTestId('work-plan-editor-picker-option-srv-1-deck_cd_w1')).toBeNull();
    expect(screen.queryByTestId('work-plan-editor-picker-option-srv-1-deck_sub_xyz123')).toBeNull();

    // Toggling showSubSessions reveals sub-session
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-show-subs-toggle'));
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-orphan-toggle-same'));
    expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_sub_xyz123')).toBeTruthy();

    // Nested Escape closes ONLY the agent picker, leaving WorkPlanEditorModal open!
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('work-plan-editor-picker-modal')).toBeNull();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Switch conversation from aip -> cd; derived project follows automatically (no stale aip!)
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-editor-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain'));
    await waitFor(() => {
      expect(projectInput.value).toBe('cd');
    });

    // Submitting without editing project sends derived project `cd`
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Auto Project Plan' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
      expect((screen.getByTestId('work-plan-editor-save') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(submittedBodies[0]).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      projectName: 'cd',
    });

    // Clear target -> derived project clears cleanly
    fireEvent.click(screen.getByTestId('work-plan-editor-target-clear'));
    expect(projectInput.value).toBe('');

    // Re-bind cd, type custom project name -> submits custom project name; reset reverts to following cd
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-editor-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain'));
    expect(projectInput.value).toBe('cd');
    fireEvent.input(projectInput, { target: { value: 'Q1 专项' } });
    expect(projectInput.value).toBe('Q1 专项');
    expect(screen.getByTestId('work-plan-editor-project-reset')).toBeTruthy();

    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(2);
    });
    expect(submittedBodies[1]).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      projectName: 'Q1 专项',
    });

    fireEvent.click(screen.getByTestId('work-plan-editor-project-reset'));
    expect(projectInput.value).toBe('cd');
  });

  it('allows creating an unbound plan with a custom project name', async () => {
    render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={SAMPLE_SESSIONS}
        defaultTarget={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Unbound Custom Plan' } });
    fireEvent.input(screen.getByTestId('work-plan-editor-project'), { target: { value: 'Standalone Project' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
    });
    expect(submittedBodies[0]).toMatchObject({
      title: 'Unbound Custom Plan',
      projectName: 'Standalone Project',
    });
    expect(submittedBodies[0]!.serverId).toBeUndefined();
    expect(submittedBodies[0]!.sessionName).toBeUndefined();
  });

  it('preserves existing custom project when editing and keeps offline bound target chip visible', () => {
    const customPlan = makePlan({
      id: 'wp_custom',
      serverId: 'srv-missing',
      serverName: 'GhostNode',
      sessionName: 'deck_ghost_brain',
      sessionLabel: 'Ghost Brain',
      projectName: 'Custom Special Project',
    });

    render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={customPlan}
        availableSessions={SAMPLE_SESSIONS}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // Offline/missing bound session chip renders cleanly
    expect(screen.getByTestId('work-plan-editor-target').textContent).toContain('Ghost Brain · GhostNode');
    // Existing custom project name is preserved untouched
    expect((screen.getByTestId('work-plan-editor-project') as HTMLInputElement).value).toBe('Custom Special Project');
  });

  it('uses shared picker trigger (not <select>) in WorkPlanDetailDrawer for unbound plans', async () => {
    const unboundPlan = makePlan({
      id: 'wp_unbound',
      serverId: null,
      serverName: null,
      sessionName: null,
      sessionLabel: null,
      projectName: null,
    });

    render(
      <WorkPlanDetailDrawer
        open
        plan={unboundPlan}
        feedbackReports={[]}
        availableSessions={SAMPLE_SESSIONS}
        onExecute={vi.fn(async () => true)}
        onRetrySend={vi.fn(async () => {})}
        onClose={vi.fn()}
        onEdit={vi.fn()}
        onUpdate={vi.fn(async () => unboundPlan)}
        onDelete={vi.fn(async () => true)}
        onOpenReport={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId('work-plan-drawer-target-select');
    expect(trigger.tagName).toBe('BUTTON');
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-drawer-picker-modal');
    expect(screen.queryByTestId('work-plan-drawer-picker-option-srv-1-deck_cd_w1')).toBeNull();
    // Pressing Escape inside the drawer picker closes ONLY the picker
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('work-plan-drawer-picker-modal')).toBeNull();
    });
    // Re-open and pick CodeDeck
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-drawer-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-drawer-picker-option-srv-1-deck_cd_brain'));
    await waitFor(() => {
      expect(trigger.textContent).toContain('CodeDeck · Alpha');
    });
  });
});
