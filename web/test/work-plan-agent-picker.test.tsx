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
  buildCandidateOnlineMap,
  formatCandidateDisplayName,
  formatWorkPlanTargetReadable,
  mergeApiAndFallbackCandidates,
  workPlanSessionOptionsToCandidates,
} from '../src/util/agent-session-picker.js';
import type { QuickCollabCandidatesResponse } from '@shared/quick-collab-agents.js';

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
  const patchedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let candidatesResponder: () => Promise<Response>;

  beforeEach(() => {
    submittedBodies.length = 0;
    patchedCalls.length = 0;
    candidatesResponder = async () => jsonResponse({ currentSubs: [], sameServer: [], remoteServers: [] });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/quick-collab/candidates')) {
        return candidatesResponder();
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchedCalls.push({ url, body });
        return jsonResponse({
          plan: makePlan({
            title: String(body.title ?? 'Plan 1'),
            projectName: 'Q1 专项',
          }),
        });
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'POST') {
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

  // ── Round 2 REWORK causal counterexamples (P0-1 .. P0-5) ──

  it('P0-1: preserves existing custom projectName when bound session metadata arrives late and sends PATCH on title-only edit', async () => {
    const customPlan = makePlan({
      id: 'wp_late_meta',
      serverId: 'srv-1',
      serverName: 'Alpha',
      sessionName: 'deck_aip_brain',
      sessionLabel: 'AIP Brain',
      projectName: 'Q1 专项',
      title: 'Original Title',
    });

    const { rerender } = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={customPlan}
        availableSessions={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const projectInput = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(projectInput.value).toBe('Q1 专项');

    // Real session arrives late with projectName "aip" — custom project MUST NOT be clobbered.
    rerender(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={customPlan}
        availableSessions={[SAMPLE_SESSIONS[0]!]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(projectInput.value).toBe('Q1 专项');
    expect(screen.getByTestId('work-plan-editor-project-reset')).toBeTruthy();

    // Editing only title sends PATCH without rewriting projectName to "aip".
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Renamed Title' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(patchedCalls).toHaveLength(1);
    });
    expect(submittedBodies).toHaveLength(0);
    expect(patchedCalls[0]!.body).toEqual({ title: 'Renamed Title' });
  });

  it('P0-1: explicit reset after late session load switches back to following real session project', async () => {
    const customPlan = makePlan({
      id: 'wp_late_reset',
      serverId: 'srv-1',
      serverName: 'Alpha',
      sessionName: 'deck_aip_brain',
      sessionLabel: 'AIP Brain',
      projectName: 'Q1 专项',
    });

    const { rerender } = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={customPlan}
        availableSessions={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    rerender(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={customPlan}
        availableSessions={[SAMPLE_SESSIONS[0]!]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const projectInput = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(projectInput.value).toBe('Q1 专项');
    fireEvent.click(screen.getByTestId('work-plan-editor-project-reset'));
    expect(projectInput.value).toBe('aip');
  });

  it('P0-2: merges non-empty API response with missing host session and updates open picker when availableSessions arrives late', async () => {
    const apiBody: QuickCollabCandidatesResponse = {
      currentSubs: [
        {
          serverId: 'srv-1',
          serverName: 'Alpha',
          sessionKey: 'deck_sub_cur',
          sessionId: null,
          kind: 'sub',
          defaultName: 'Alpha:deck_aip_brain:CurBot',
          online: false,
          alreadyAdded: false,
          projectName: 'aip',
          sessionLabel: 'AIP Brain',
          subLabel: 'CurBot',
          parentSession: 'deck_aip_brain',
          state: null,
          agentType: null,
        },
      ],
      sameServer: [
        {
          serverId: 'srv-1',
          serverName: 'Alpha',
          sessionKey: 'deck_cd_brain',
          sessionId: null,
          kind: 'main',
          defaultName: 'Alpha:CodeDeck',
          online: true,
          alreadyAdded: false,
          projectName: 'cd',
          sessionLabel: 'CodeDeck',
          subLabel: null,
          parentSession: null,
          state: null,
          agentType: null,
        },
      ],
      remoteServers: [],
    };
    candidatesResponder = async () => jsonResponse(apiBody);

    // 1. Non-empty API response omits host `deck_aip_brain`, yet clearing and re-opening still lists `aip` in sameServer.
    const { unmount } = render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={[SAMPLE_SESSIONS[0]!, SAMPLE_SESSIONS[2]!]}
        defaultTarget={SAMPLE_SESSIONS[0]!}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    await screen.findByTestId('work-plan-editor-picker-modal');
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain')).toBeTruthy();
      expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_aip_brain')).toBeTruthy();
    });
    // P0-3: currentSubs tab & deck_sub_cur MUST be hidden when showSubSessions is unchecked!
    expect(screen.queryByTestId('work-plan-editor-picker-tab-currentSubs')).toBeNull();
    expect(screen.queryByTestId('work-plan-editor-picker-option-srv-1-deck_sub_cur')).toBeNull();
    expect(screen.getByTestId('work-plan-editor-picker-tab-sameServer').getAttribute('aria-selected')).toBe('true');

    // Toggling showSubSessions ON reveals currentSubs tab & row (wait for API response to populate currentSubs);
    // toggling OFF hides & switches tab back.
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-show-subs-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-picker-tab-currentSubs').textContent).toContain('(1)');
    });
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-tab-currentSubs'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-picker-current-subs-toggle').getAttribute('aria-expanded')).toBe('false');
    });
    expect(screen.queryByTestId('work-plan-editor-picker-option-srv-1-deck_sub_cur')).toBeNull();
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-current-subs-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_sub_cur')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-show-subs-toggle'));
    expect(screen.queryByTestId('work-plan-editor-picker-tab-currentSubs')).toBeNull();
    expect(screen.getByTestId('work-plan-editor-picker-tab-sameServer').getAttribute('aria-selected')).toBe('true');
    unmount();

    // 2. Open drawer picker with no host context and empty availableSessions, then load sessions late -> options appear, search preserved.
    const unboundPlan = makePlan({ id: 'wp_late_fb', serverId: null, serverName: null, sessionName: null, sessionLabel: null, projectName: null });
    const drawer = render(
      <WorkPlanDetailDrawer
        open
        plan={unboundPlan}
        feedbackReports={[]}
        availableSessions={[]}
        onExecute={vi.fn(async () => true)}
        onRetrySend={vi.fn(async () => {})}
        onClose={vi.fn()}
        onEdit={vi.fn()}
        onUpdate={vi.fn(async () => unboundPlan)}
        onDelete={vi.fn(async () => true)}
        onOpenReport={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('work-plan-drawer-target-select'));
    await screen.findByTestId('work-plan-drawer-picker-modal');
    const searchInput = screen.getByTestId('work-plan-drawer-picker-search-input') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: 'Code' } });

    drawer.rerender(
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
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-drawer-picker-option-srv-1-deck_cd_brain')).toBeTruthy();
    });
    expect(searchInput.value).toBe('Code');
    drawer.unmount();

    // 3. API failure then late availableSessions arrival -> options appear without wiping search.
    candidatesResponder = async () => jsonResponse({ error: 'boom' }, 500);
    const editor = render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={[]}
        defaultTarget={SAMPLE_SESSIONS[0]!}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    await screen.findByTestId('work-plan-editor-picker-modal');
    const edSearch = screen.getByTestId('work-plan-editor-picker-search-input') as HTMLInputElement;
    fireEvent.input(edSearch, { target: { value: 'Code' } });
    editor.rerender(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={SAMPLE_SESSIONS}
        defaultTarget={SAMPLE_SESSIONS[0]!}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain')).toBeTruthy();
    });
    expect(edSearch.value).toBe('Code');
  });

  it('P0-3: ignores legacy worker defaultTarget in create mode and submits unbound', async () => {
    render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={SAMPLE_SESSIONS}
        defaultTarget={SAMPLE_SESSIONS[1]!}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId('work-plan-editor-target');
    expect(trigger.classList.contains('has-value')).toBe(false);
    expect((screen.getByTestId('work-plan-editor-project') as HTMLInputElement).value).toBe('');

    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'No Legacy Default' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
    });
    expect(submittedBodies[0]!.serverId).toBeUndefined();
    expect(submittedBodies[0]!.sessionName).toBeUndefined();
  });

  it('P0-4: strips raw deck_sub_* segments and avoids hardcoded sub fallback on display labels', async () => {
    const unlabelledLocalSub: WorkPlanSessionOption = {
      serverId: 'srv-1',
      serverName: 'Alpha',
      sessionName: 'deck_sub_local_bare',
      sessionLabel: null,
      projectName: null,
      online: true,
    };
    const converted = workPlanSessionOptionsToCandidates([unlabelledLocalSub], 'srv-1', 'deck_aip_brain');
    expect(converted.sameServer[0]!.defaultName).not.toContain('sub');
    expect(converted.sameServer[0]!.sessionLabel).toBeNull();

    render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={[unlabelledLocalSub]}
        defaultTarget={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const trigger = screen.getByTestId('work-plan-editor-target');
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-editor-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-show-subs-toggle'));
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-orphan-toggle-srv-1'));

    const bareRow = screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_sub_local_bare');
    expect(bareRow.textContent).not.toContain('deck_sub_');
    expect(bareRow.textContent).toContain('Alpha:Sub');
    fireEvent.click(bareRow);
    await waitFor(() => {
      expect(trigger.textContent).not.toContain('deck_sub_');
      expect(trigger.textContent).toContain('Sub · Alpha');
    });

    const directRow = {
      serverId: 'srv-1',
      serverName: 'Alpha',
      sessionKey: 'deck_sub_direct1',
      sessionId: null,
      kind: 'sub' as const,
      defaultName: 'Alpha:deck_sub_direct1:Helper',
      online: true,
      alreadyAdded: false,
      projectName: null,
      sessionLabel: null,
      subLabel: 'Helper',
      parentSession: null,
      state: null,
      agentType: null,
    };
    const orphanRow = { ...directRow, sessionKey: 'deck_sub_orphan1', defaultName: 'Alpha:deck_sub_orphan1', subLabel: null };
    expect(formatCandidateDisplayName(directRow, '子会话')).toBe('Alpha:Helper');
    expect(formatCandidateDisplayName(orphanRow, '子会话')).toBe('Alpha:子会话');
    expect(formatCandidateDisplayName(orphanRow, '子会话')).not.toContain('deck_sub_');
  });

  it('P0-5: preserves API online=false over fallback true and renders neutral dot for missing/unknown editing targets', async () => {
    const offlineApi: QuickCollabCandidatesResponse = {
      currentSubs: [],
      sameServer: [
        {
          serverId: 'srv-1',
          serverName: 'Alpha',
          sessionKey: 'deck_cd_brain',
          sessionId: null,
          kind: 'main',
          defaultName: 'Alpha:CodeDeck',
          online: false,
          alreadyAdded: false,
          projectName: 'cd',
          sessionLabel: 'CodeDeck',
          subLabel: null,
          parentSession: null,
          state: null,
          agentType: null,
        },
      ],
      remoteServers: [],
    };
    candidatesResponder = async () => jsonResponse(offlineApi);

    const onlineFallback: WorkPlanSessionOption[] = [
      { ...SAMPLE_SESSIONS[0]!, online: true },
      { ...SAMPLE_SESSIONS[2]!, online: true },
    ];
    const merged = mergeApiAndFallbackCandidates(offlineApi, onlineFallback, 'srv-1', 'deck_aip_brain');
    expect(merged.sameServer.find((c) => c.sessionKey === 'deck_cd_brain')!.online).toBe(false);
    expect(merged.sameServer.find((c) => c.sessionKey === 'deck_aip_brain')!.online).toBe(true);
    const onlineMap = buildCandidateOnlineMap(offlineApi, onlineFallback);
    expect(onlineMap.get('srv-1\0deck_cd_brain')).toBe(false);
    expect(onlineMap.get('srv-1\0deck_aip_brain')).toBe(true);

    const createView = render(
      <WorkPlanEditorModal
        open
        mode="create"
        availableSessions={onlineFallback}
        defaultTarget={onlineFallback[0]!}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const trigger = screen.getByTestId('work-plan-editor-target');
    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-editor-picker-modal');
    await waitFor(() => {
      const opt = screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain');
      expect(opt.querySelector('.quick-collab-dot')?.classList.contains('is-online')).toBe(false);
    });
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain'));
    await waitFor(() => {
      const dot = trigger.querySelector('.quick-collab-dot');
      expect(dot).toBeTruthy();
      expect(dot!.classList.contains('is-online')).toBe(false);
      expect(dot!.getAttribute('title')).toBe('Offline');
    });
    createView.unmount();

    const ghostPlan = makePlan({
      id: 'wp_ghost',
      serverId: 'srv-missing',
      serverName: 'GhostNode',
      sessionName: 'deck_ghost_brain',
      sessionLabel: 'Ghost Brain',
      projectName: 'Custom',
    });
    render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={ghostPlan}
        availableSessions={onlineFallback}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const ghostTrigger = screen.getByTestId('work-plan-editor-target');
    const ghostDot = ghostTrigger.querySelector('.quick-collab-dot');
    expect(ghostDot).toBeTruthy();
    expect(ghostDot!.classList.contains('is-online')).toBe(false);
    expect(ghostDot!.classList.contains('is-unknown')).toBe(true);
    expect(ghostDot!.getAttribute('title')).toBe('Status unknown');
    expect(screen.getByTestId('work-plan-editor-target-clear')).toBeTruthy();
  });

  // ── Round 3 REWORK causal counterexamples (late matching projectName & edit unbound host) ──

  it('Round 3 P0-1: late-arriving matching original session follows on rebind and clears on unbind', async () => {
    const matchingPlan = makePlan({
      id: 'wp_late_match',
      serverId: 'srv-1',
      serverName: 'Alpha',
      sessionName: 'deck_aip_brain',
      sessionLabel: 'AIP Brain',
      projectName: 'aip',
      title: 'Match Plan',
    });

    // Rebind path: availableSessions=[] -> [aip, cd], confirm following hint, rebind to cd -> submits projectName='cd'.
    const rebindView = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={matchingPlan}
        availableSessions={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const projectInput = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(projectInput.value).toBe('aip');

    rebindView.rerender(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={matchingPlan}
        availableSessions={[SAMPLE_SESSIONS[0]!, SAMPLE_SESSIONS[2]!]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-project-following')).toBeTruthy();
    });
    expect(screen.queryByTestId('work-plan-editor-project-reset')).toBeNull();

    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    await screen.findByTestId('work-plan-editor-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain'));
    await waitFor(() => {
      expect(projectInput.value).toBe('cd');
    });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
    });
    expect(submittedBodies[0]).toMatchObject({
      planId: 'wp_late_match',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      projectName: 'cd',
    });
    rebindView.unmount();

    // Unbind path: availableSessions=[] -> [aip, cd], clear target -> input='' and submits projectName=null.
    const unbindView = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={matchingPlan}
        availableSessions={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    unbindView.rerender(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={matchingPlan}
        availableSessions={[SAMPLE_SESSIONS[0]!, SAMPLE_SESSIONS[2]!]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('work-plan-editor-project-following')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('work-plan-editor-target-clear'));
    const unbindProjectInput = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(unbindProjectInput.value).toBe('');
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(2);
    });
    expect(submittedBodies[1]).toMatchObject({
      planId: 'wp_late_match',
      serverId: null,
      sessionName: null,
      projectName: null,
    });
  });

  it('Round 3 P0-2: editing an unbound plan keeps it unbound while using valid defaultTarget to query API-only candidates and ignoring legacy worker defaultTarget', async () => {
    const apiUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/quick-collab/candidates')) {
        apiUrls.push(url);
        return jsonResponse({
          currentSubs: [],
          sameServer: [
            {
              serverId: 'srv-1',
              serverName: 'Alpha',
              sessionKey: 'deck_cd_brain',
              sessionId: null,
              kind: 'main',
              defaultName: 'Alpha:CodeDeck',
              online: true,
              alreadyAdded: false,
              projectName: 'cd',
              sessionLabel: 'CodeDeck',
              subLabel: null,
              parentSession: null,
              state: null,
              agentType: null,
            },
          ],
          remoteServers: [],
        });
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        submittedBodies.push(body);
        return jsonResponse({
          plan: makePlan({
            id: String(body.planId ?? 'wp_unbound_edit'),
            title: String(body.title ?? 'Unbound Plan'),
            serverId: (body.serverId as string | null) ?? null,
            sessionName: (body.sessionName as string | null) ?? null,
            projectName: (body.projectName as string | null) ?? null,
          }),
          created: false,
          updated: true,
        });
      }
      if (url.includes(WORK_PLANS_API_PATH) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchedCalls.push({ url, body });
        return jsonResponse({
          plan: makePlan({
            id: 'wp_unbound_edit',
            title: String(body.title ?? 'Unbound Plan'),
            serverId: null,
            sessionName: null,
            projectName: null,
          }),
        });
      }
      return jsonResponse({});
    }));

    const unboundPlan = makePlan({
      id: 'wp_unbound_edit',
      serverId: null,
      serverName: null,
      sessionName: null,
      sessionLabel: null,
      projectName: null,
      title: 'Unbound Plan',
    });

    // 1. Valid defaultTarget (`aip`): stays unbound on open, queries API with `aip`, keeps local `aip`, picks API-only `cd` and saves.
    const view1 = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={unboundPlan}
        availableSessions={[{ ...SAMPLE_SESSIONS[0]!, online: true }]}
        defaultTarget={{ ...SAMPLE_SESSIONS[0]!, online: true }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const trigger = screen.getByTestId('work-plan-editor-target');
    expect(trigger.classList.contains('has-value')).toBe(false);

    fireEvent.click(trigger);
    await screen.findByTestId('work-plan-editor-picker-modal');
    await waitFor(() => {
      expect(apiUrls.length).toBeGreaterThanOrEqual(1);
      expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain')).toBeTruthy();
      expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_aip_brain')).toBeTruthy();
    });
    expect(apiUrls[0]).toContain('deck_aip_brain');

    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_cd_brain'));
    await waitFor(() => {
      expect((screen.getByTestId('work-plan-editor-project') as HTMLInputElement).value).toBe('cd');
    });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
    });
    expect(submittedBodies[0]).toMatchObject({
      planId: 'wp_unbound_edit',
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      projectName: 'cd',
    });
    view1.unmount();

    // 2. Saving unbound plan without choosing a target keeps it unbound (PATCH title only, no auto-bind to defaultTarget).
    const view2 = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={unboundPlan}
        availableSessions={[{ ...SAMPLE_SESSIONS[0]!, online: true }]}
        defaultTarget={{ ...SAMPLE_SESSIONS[0]!, online: true }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Still Unbound' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(patchedCalls).toHaveLength(1);
    });
    expect(patchedCalls[0]!.body).toEqual({ title: 'Still Unbound' });
    view2.unmount();

    // 3. Legacy worker defaultTarget (`deck_aip_w26`) is excluded as query host (0 API requests, stays unbound).
    apiUrls.length = 0;
    render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={unboundPlan}
        availableSessions={[{ ...SAMPLE_SESSIONS[0]!, online: true }]}
        defaultTarget={SAMPLE_SESSIONS[1]!}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const trigger3 = screen.getByTestId('work-plan-editor-target');
    expect(trigger3.classList.contains('has-value')).toBe(false);
    fireEvent.click(trigger3);
    await screen.findByTestId('work-plan-editor-picker-modal');
    expect(apiUrls).toHaveLength(0);
    expect(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_aip_brain')).toBeTruthy();
  });

  it('Round 4 P0-1: bound plan with null projectName enters auto mode on immediate and late session load and saves selected conversation project', async () => {
    const emptyProjectPlan = makePlan({
      id: 'wp_null_project',
      serverId: 'srv-1',
      serverName: 'Alpha',
      sessionName: 'deck_aip_brain',
      sessionLabel: 'AIP Brain',
      projectName: null,
      title: 'Null Project Plan',
    });

    // 1. Immediate session load: follows `aip`, no reset button, re-selecting original conversation & editing title saves projectName='aip'.
    const immediateView = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={emptyProjectPlan}
        availableSessions={[SAMPLE_SESSIONS[0]!]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const immProject = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(immProject.value).toBe('aip');
    expect(screen.getByTestId('work-plan-editor-project-following')).toBeTruthy();
    expect(screen.queryByTestId('work-plan-editor-project-reset')).toBeNull();

    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    await screen.findByTestId('work-plan-editor-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_aip_brain'));
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Immediate Save' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
    });
    expect(submittedBodies[0]).toMatchObject({
      planId: 'wp_null_project',
      serverId: 'srv-1',
      sessionName: 'deck_aip_brain',
      projectName: 'aip',
      title: 'Immediate Save',
    });
    immediateView.unmount();

    // 2. Late session load: starts empty while metadata is missing, switches to `aip` once loaded, re-selecting original & editing title saves projectName='aip'.
    const lateView = render(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={emptyProjectPlan}
        availableSessions={[]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const lateProject = screen.getByTestId('work-plan-editor-project') as HTMLInputElement;
    expect(lateProject.value).toBe('');

    lateView.rerender(
      <WorkPlanEditorModal
        open
        mode="edit"
        editingPlan={emptyProjectPlan}
        availableSessions={[SAMPLE_SESSIONS[0]!]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(lateProject.value).toBe('aip');
    });
    expect(screen.getByTestId('work-plan-editor-project-following')).toBeTruthy();
    expect(screen.queryByTestId('work-plan-editor-project-reset')).toBeNull();

    fireEvent.click(screen.getByTestId('work-plan-editor-target'));
    await screen.findByTestId('work-plan-editor-picker-modal');
    fireEvent.click(screen.getByTestId('work-plan-editor-picker-option-srv-1-deck_aip_brain'));
    fireEvent.input(screen.getByTestId('work-plan-editor-title'), { target: { value: 'Late Save' } });
    fireEvent.click(screen.getByTestId('work-plan-editor-save'));
    await waitFor(() => {
      expect(submittedBodies).toHaveLength(2);
    });
    expect(submittedBodies[1]).toMatchObject({
      planId: 'wp_null_project',
      serverId: 'srv-1',
      sessionName: 'deck_aip_brain',
      projectName: 'aip',
      title: 'Late Save',
    });
  });
});
