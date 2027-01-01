/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  listQuickCollabAgentsWithMeta: vi.fn(),
  listQuickCollabCandidates: vi.fn(),
  syncOrgUnitQuickCollab: vi.fn(),
  fetchAdvisoryCouncilConfig: vi.fn(),
  fetchAdoptableSubSessions: vi.fn(),
  adoptAdvisoryCouncilSubSession: vi.fn(),
  detachAdvisoryCouncilSlot: vi.fn(),
  applyAdvisoryCouncilConfig: vi.fn(),
}));

vi.mock('../src/api/quick-collab.js', () => ({
  listQuickCollabAgentsWithMeta: apiMocks.listQuickCollabAgentsWithMeta,
  listQuickCollabCandidates: apiMocks.listQuickCollabCandidates,
  syncOrgUnitQuickCollab: apiMocks.syncOrgUnitQuickCollab,
}));

vi.mock('../src/api/advisory-council.js', () => ({
  fetchAdvisoryCouncilConfig: apiMocks.fetchAdvisoryCouncilConfig,
  fetchAdoptableSubSessions: apiMocks.fetchAdoptableSubSessions,
  adoptAdvisoryCouncilSubSession: apiMocks.adoptAdvisoryCouncilSubSession,
  detachAdvisoryCouncilSlot: apiMocks.detachAdvisoryCouncilSlot,
  applyAdvisoryCouncilConfig: apiMocks.applyAdvisoryCouncilConfig,
}));

vi.mock('../src/components/SessionIdentityTabs.js', () => ({
  SessionIdentityTabs: ({ sessionName }: { sessionName: string }) => h('div', { 'data-testid': 'mock-identity-tabs' }, sessionName),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) => {
      if (typeof opts === 'string') return opts;
      if (key === 'quick_collab.tab_quick_collab') return 'Quick Collab';
      if (key === 'advisoryCouncil.modal.tabLabel') return 'Advisory Council';
      if (key === 'advisoryCouncil.broadcast_label') return 'council';
      if (key === 'advisoryCouncil.modal.inOpenPairBadge') return 'In open task';
      if (key === 'advisoryCouncil.modal.adoptButton') return 'Add to Council';
      if (key === 'advisoryCouncil.modal.detachButton') return 'Detach from Council';
      if (key === 'advisoryCouncil.settings.seatCount' && opts) return `${opts.count}/${opts.max} Advisors`;
      if (key === 'advisoryCouncil.settings.limitReached' && opts) return `Limit reached (${opts.max}/${opts.max})`;
      return key;
    },
  }),
}));

import { QuickCollabAgentsModal } from '../src/components/QuickCollabAgentsModal.js';
import { resetAdvisoryCouncilStore } from '../src/stores/advisory-council-store.js';

describe('QuickCollabAgentsModal top-level Advisory Council tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAdvisoryCouncilStore();
    apiMocks.listQuickCollabAgentsWithMeta.mockResolvedValue({
      agents: [],
      syncableSubDeptCount: 0,
    });
    apiMocks.syncOrgUnitQuickCollab.mockResolvedValue({ ok: true, addedCount: 0 });
    apiMocks.listQuickCollabCandidates.mockResolvedValue({
      currentSubs: [
        { serverId: 'srv_1', sessionKey: 'deck_sub_idle', kind: 'sub', label: 'Idle Sub', online: true, alreadyAdded: false },
        { serverId: 'srv_1', sessionKey: 'deck_sub_adv1', kind: 'sub', label: 'Adv One', online: true, alreadyAdded: false },
      ],
      sameServer: [],
      remoteServers: [],
    });
    apiMocks.fetchAdvisoryCouncilConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: 5,
      config: {
        templateId: null,
        slots: [{ slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Adv One', sessionName: 'deck_sub_adv1', adopted: true }],
        updatedAt: 1000,
      },
    });
    apiMocks.fetchAdoptableSubSessions.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      adoptableSubSessions: [
        { sessionName: 'deck_sub_idle', label: 'Idle Sub', agentType: 'claude-code', model: 'sonnet', state: 'idle', pinned: false, inOpenPair: false },
        { sessionName: 'deck_sub_busy', label: 'Busy Sub', agentType: 'codex-sdk', model: 'gpt', state: 'running', pinned: false, inOpenPair: true, openPairTitle: 'Audit Fix' },
      ],
      daemonOffline: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows two top-level tabs for main sessions and strictly excludes advisors from Quick Collab currentSubs', async () => {
    const onRefreshAgents = vi.fn().mockResolvedValue([]);
    const onCouncilConfigUpdated = vi.fn();
    const onMentionCouncil = vi.fn();

    const { getByTestId, queryByTestId } = render(h(QuickCollabAgentsModal, {
      open: true,
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      isMainSession: true,
      agents: [],
      councilConfig: {
        templateId: null,
        slots: [{ slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Adv One', sessionName: 'deck_sub_adv1', adopted: true }],
        updatedAt: 1000,
      },
      councilMembers: [{
        slotId: 'slot_1',
        roleKey: 'architect',
        roleLabel: 'Adv One',
        serverId: 'srv_1',
        sessionKey: 'deck_sub_adv1',
        kind: 'sub',
        effectiveAlias: 'Adv One',
        defaultName: 'Adv One',
        online: true,
        missing: false,
      }],
      onClose: vi.fn(),
      onAdd: vi.fn(),
      onUpdate: vi.fn(),
      onRemove: vi.fn(),
      onRefreshAgents,
      onCouncilConfigUpdated,
      onMentionCouncil,
    }));

    expect(getByTestId('quick-collab-top-tabs')).toBeTruthy();
    expect(getByTestId('quick-collab-top-tab-collab').textContent).toContain('Quick Collab');
    expect(getByTestId('quick-collab-top-tab-council').textContent).toContain('1/5');

    // Wait for candidates load: council member `deck_sub_adv1` must NOT appear under Quick Collab.
    await waitFor(() => {
      expect(getByTestId('quick-collab-tab-currentSubs').textContent).toContain('(1)');
    });
    fireEvent.click(getByTestId('quick-collab-current-subs-toggle'));
    await waitFor(() => {
      expect(getByTestId('quick-collab-candidate-srv_1-deck_sub_idle')).toBeTruthy();
    });
    expect(queryByTestId('quick-collab-candidate-srv_1-deck_sub_adv1')).toBeNull();

    // Switch to Advisory Council tab.
    fireEvent.click(getByTestId('quick-collab-top-tab-council'));
    await waitFor(() => {
      expect(getByTestId('council-modal-adoptable-deck_sub_idle')).toBeTruthy();
      expect(getByTestId('council-modal-adoptable-deck_sub_busy')).toBeTruthy();
    });

    // Busy sub-session is disabled with badge.
    expect((getByTestId('council-modal-adopt-btn-deck_sub_busy') as HTMLButtonElement).disabled).toBe(true);
    expect(getByTestId('council-modal-in-pair-deck_sub_busy')).toBeTruthy();

    // Adopt idle sub-session.
    apiMocks.adoptAdvisoryCouncilSubSession.mockResolvedValueOnce({
      ok: true,
      config: {
        templateId: null,
        slots: [
          { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Adv One', sessionName: 'deck_sub_adv1', adopted: true },
          { slotId: 'adopted_1', roleKey: 'custom_advisor', roleLabel: 'Idle Sub', sessionName: 'deck_sub_idle', adopted: true },
        ],
        updatedAt: 2000,
      },
    });
    fireEvent.click(getByTestId('council-modal-adopt-btn-deck_sub_idle'));
    await waitFor(() => {
      expect(apiMocks.adoptAdvisoryCouncilSubSession).toHaveBeenCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', subSessionName: 'deck_sub_idle', roleLabel: 'Idle Sub' },
        null,
      );
      expect(onCouncilConfigUpdated).toHaveBeenCalled();
    });

    // Detach advisor calls detach API (never remove_slot).
    apiMocks.detachAdvisoryCouncilSlot.mockResolvedValueOnce({
      ok: true,
      config: { templateId: null, slots: [], updatedAt: 3000 },
    });
    fireEvent.click(getByTestId('council-modal-detach-slot_1'));
    await waitFor(() => {
      expect(apiMocks.detachAdvisoryCouncilSlot).toHaveBeenCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', slotId: 'slot_1', subSessionName: 'deck_sub_adv1' },
        null,
      );
    });
  });

  it('hides the Advisory Council tab when opened inside a sub-session window', () => {
    const { queryByTestId } = render(h(QuickCollabAgentsModal, {
      open: true,
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_sub_child',
      isMainSession: false,
      agents: [],
      onClose: vi.fn(),
      onAdd: vi.fn(),
      onUpdate: vi.fn(),
      onRemove: vi.fn(),
    }));
    expect(queryByTestId('quick-collab-top-tabs')).toBeNull();
    expect(queryByTestId('quick-collab-top-tab-council')).toBeNull();
  });

  it('keeps all 7 locale files in parity without forbidden jargon or old naming', () => {
    const localesDir = path.resolve(__dirname, '../src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const en = JSON.parse(readFileSync(path.join(localesDir, 'en.json'), 'utf8'));
    const expectedKeys = Object.keys(en.advisoryCouncil.modal).sort();

    expect(en.advisoryCouncil.modal.tabLabel).toBe('Advisory Council');
    const expectedGuidanceKeys = Object.keys(en.advisoryCouncil.roleGuidance).sort();
    expect(expectedGuidanceKeys.length).toBeGreaterThanOrEqual(17);
    for (const loc of locales) {
      const data = JSON.parse(readFileSync(path.join(localesDir, `${loc}.json`), 'utf8'));
      expect(typeof data.quick_collab.tab_quick_collab).toBe('string');
      expect(typeof data.quick_collab.subordinate_dept_badge).toBe('string');
      expect(typeof data.quick_collab.sync_subordinate_depts).toBe('string');
      expect(Object.keys(data.advisoryCouncil.modal).sort()).toEqual(expectedKeys);
      expect(Object.keys(data.advisoryCouncil.roleGuidance).sort()).toEqual(expectedGuidanceKeys);
      const serialized = JSON.stringify(data.advisoryCouncil.modal);
      expect(serialized).not.toMatch(/\bL[012]\b/);
      expect(serialized).not.toContain('副脑');
      expect(serialized).not.toContain('副腦');
    }
  });

  it('localizes preset guidance, built-in advisor names, hides raw deck_sub_* subtitles, and maps API 502 errors', async () => {
    const { ApiError } = await import('../src/api.js');
    apiMocks.fetchAdoptableSubSessions.mockResolvedValue({ adoptableSubSessions: [], daemonOffline: false });
    apiMocks.fetchAdvisoryCouncilConfig.mockResolvedValue({ ok: true, config: null, slotIdentities: {} });
    apiMocks.applyAdvisoryCouncilConfig.mockRejectedValueOnce(
      new ApiError(502, JSON.stringify({ error: 'advisory_council_internal_error', message: 'Upstream slot spawn failed' })),
    );

    const councilConfig = {
      templateId: 'ops_infra_2',
      slots: [
        {
          slotId: 'slot_1',
          roleKey: 'reliability_ops',
          roleLabel: 'Reliability Advisor',
          agentType: 'claude-code-sdk',
          model: 'claude-sonnet',
          sessionName: 'deck_sub_secret_raw_id_1',
        },
        {
          slotId: 'slot_2',
          roleKey: 'security_boundary',
          roleLabel: 'My Custom Security Lead',
          agentType: 'codex-sdk',
          model: 'gpt-6.2-sol',
          sessionName: 'deck_sub_secret_raw_id_2',
        },
      ],
      updatedAt: 5000,
    };

    const { getByTestId, queryByTestId } = render(h(QuickCollabAgentsModal, {
      open: true,
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      isMainSession: true,
      agents: [],
      councilConfig,
      councilMembers: [],
      onClose: vi.fn(),
      onAdd: vi.fn(),
      onUpdate: vi.fn(),
      onRemove: vi.fn(),
      onCouncilConfigUpdated: vi.fn(),
    }));

    fireEvent.click(getByTestId('quick-collab-top-tab-council'));
    await waitFor(() => {
      expect(getByTestId('council-modal-active-template')).toBeTruthy();
    });

    // Preset template description and role lineup use localized template/role keys.
    const activeTplText = getByTestId('council-modal-active-template').textContent ?? '';
    expect(activeTplText).toContain('advisoryCouncil.templates.ops_infra_2.label');
    expect(activeTplText).toContain('advisoryCouncil.templates.ops_infra_2.description');
    expect(activeTplText).toContain('advisoryCouncil.roles.reliability_ops');
    expect(activeTplText).toContain('advisoryCouncil.roles.security_boundary');

    // Visible advisor subtitles never leak raw internal `deck_sub_*` session IDs,
    // and built-in role labels resolve through `advisoryCouncil.roles.<roleKey>`.
    const row1 = getByTestId('council-modal-advisor-slot_1');
    expect(row1.textContent).toContain('advisoryCouncil.roles.reliability_ops');
    expect(row1.textContent).not.toContain('deck_sub_secret_raw_id_1');
    expect(row1.textContent).toContain('claude-code-sdk · claude-sonnet');
    expect(row1.getAttribute('data-session-key')).toBe('deck_sub_secret_raw_id_1');

    // User-customized role label is preserved verbatim.
    const row2 = getByTestId('council-modal-advisor-slot_2');
    expect(row2.textContent).toContain('My Custom Security Lead');
    expect(row2.textContent).not.toContain('deck_sub_secret_raw_id_2');

    // API 502 maps to localized error key with concise diagnostic detail — never raw `API 502: advisory_council_internal_error`.
    fireEvent.click(getByTestId('council-modal-template-general_3'));
    await waitFor(() => {
      expect(getByTestId('council-modal-error')).toBeTruthy();
    });
    const errText = getByTestId('council-modal-error').textContent ?? '';
    expect(errText).toContain('advisoryCouncil.errors.advisory_council_internal_error');
    expect(errText).not.toContain('API 502');
    expect(errText).toContain('Upstream slot spawn failed');
    expect(queryByTestId('council-modal-applying')).toBeNull();

    // Shared default-detection helpers preserve custom user labels and guidance verbatim.
    const shared = await import('@shared/advisory-council.js');
    expect(shared.isDefaultAdvisorRoleLabel('reliability_ops', 'Reliability Advisor')).toBe(true);
    expect(shared.isDefaultAdvisorRoleLabel('reliability_ops', 'My Custom Security Lead')).toBe(false);
    expect(shared.isDefaultAdvisorRoleGuidance(
      'reliability_ops',
      'Focus on rollout/rollback safety, retries, timeouts, idempotency, and production blast radius.',
    )).toBe(true);
    expect(shared.isDefaultAdvisorRoleGuidance('reliability_ops', 'Custom company SLO rules')).toBe(false);
  });

  it('uses authoritative server syncableSubDeptCount and formats @部门名 effectiveAlias when customAlias is null', async () => {
    const { formatAgentDisplayAlias } = await import('../src/util/agent-session-picker.js');
    expect(formatAgentDisplayAlias({
      id: 'qa_1',
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_chair_brain',
      targetServerId: 'srv_1',
      targetSessionKey: 'deck_tech_brain',
      targetSessionId: 's_1',
      targetKind: 'main',
      customAlias: null,
      defaultName: 'tech (MainNode)',
      effectiveAlias: '技术与工具对接部',
      serverName: 'MainNode',
      online: true,
      sessionLabel: null,
      projectName: 'tech',
      subLabel: null,
      parentSession: null,
      state: 'idle',
      agentType: 'claude-code',
      missing: false,
      isSubordinateOrgUnit: true,
      orgUnitName: '技术与工具对接部',
      sortOrder: 0,
      createdAt: 1000,
      updatedAt: 1000,
    })).toBe('技术与工具对接部');

    // syncableSubDeptCount = 0 hides the sync button (dismissed departments do not trigger it).
    apiMocks.listQuickCollabAgentsWithMeta.mockResolvedValueOnce({ agents: [], syncableSubDeptCount: 0 });
    const firstRender = render(h(QuickCollabAgentsModal, {
      open: true,
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      isMainSession: true,
      agents: [],
      onClose: vi.fn(),
      onAdd: vi.fn(),
      onUpdate: vi.fn(),
      onRemove: vi.fn(),
    }));
    await waitFor(() => {
      expect(apiMocks.listQuickCollabAgentsWithMeta).toHaveBeenCalledTimes(1);
    });
    expect(firstRender.queryByTestId('quick-collab-sync-depts-btn')).toBeNull();
    firstRender.unmount();

    // syncableSubDeptCount > 0 shows the sync button.
    apiMocks.listQuickCollabAgentsWithMeta.mockResolvedValueOnce({ agents: [], syncableSubDeptCount: 2 });
    const secondRender = render(h(QuickCollabAgentsModal, {
      open: true,
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      isMainSession: true,
      agents: [],
      onClose: vi.fn(),
      onAdd: vi.fn(),
      onUpdate: vi.fn(),
      onRemove: vi.fn(),
    }));
    await waitFor(() => {
      expect(secondRender.getByTestId('quick-collab-sync-depts-btn')).toBeTruthy();
    });
  });

  it('does not refetch council config in a loop or wipe errorMsg when parent passes an inline onCouncilConfigUpdated callback', async () => {
    const { ApiError } = await import('../src/api.js');
    apiMocks.fetchAdvisoryCouncilConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: 5,
      config: { templateId: 'ops_infra_2', slots: [], updatedAt: 1000 },
    });
    apiMocks.applyAdvisoryCouncilConfig.mockRejectedValueOnce(
      new ApiError(502, JSON.stringify({ error: 'advisory_council_internal_error', message: 'Boom' })),
    );

    const makeProps = () => ({
      open: true,
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      isMainSession: true,
      agents: [],
      councilConfig: { templateId: 'ops_infra_2', slots: [], updatedAt: 1000 },
      councilMembers: [],
      onClose: () => {},
      onAdd: async () => null,
      onUpdate: async () => null,
      onRemove: async () => true,
      onCouncilConfigUpdated: () => {},
    });

    const view = render(h(QuickCollabAgentsModal, makeProps()));
    fireEvent.click(view.getByTestId('quick-collab-top-tab-council'));
    await waitFor(() => {
      expect(apiMocks.fetchAdvisoryCouncilConfig).toHaveBeenCalledTimes(1);
    });
    // Simulate parent re-render with a fresh inline callback reference.
    view.rerender(h(QuickCollabAgentsModal, makeProps()));
    await new Promise((r) => setTimeout(r, 20));
    expect(apiMocks.fetchAdvisoryCouncilConfig).toHaveBeenCalledTimes(1);

    fireEvent.click(view.getByTestId('council-modal-template-general_3'));
    await waitFor(() => {
      expect(view.getByTestId('council-modal-error')).toBeTruthy();
    });
    // Re-rendering with another fresh inline callback must NOT clear the error alert.
    view.rerender(h(QuickCollabAgentsModal, makeProps()));
    expect(view.getByTestId('council-modal-error').textContent).toContain('advisoryCouncil.errors.advisory_council_internal_error');
  });
});
