/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitRecord } from '@shared/org-units.js';
import type { OrgDispatchRecord } from '@shared/org-dispatches.js';
import type { SessionInfo } from '../src/types.js';

const mockUpdateUnit = vi.fn();
const mockUpsertBinding = vi.fn();
const mockListSkills = vi.fn();
const mockListMcp = vi.fn();
const mockAckDriftAlert = vi.fn();
const mockFetchServerSessions = vi.fn();

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    fetchServerSessions: (...args: unknown[]) => mockFetchServerSessions(...args),
  };
});

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(),
  createOrgUnitApi: vi.fn(),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdateUnit(...args),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockUpsertBinding(...args),
}));

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: (...args: unknown[]) => mockListSkills(...args),
  runAgentSkills: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/api/agent-mcp.js', () => ({
  listAgentMcp: (...args: unknown[]) => mockListMcp(...args),
}));

vi.mock('../src/api/org-dispatches.js', () => ({
  fetchOrgDispatches: vi.fn(async () => []),
}));

const mockFetchCouncilConfig = vi.fn();

vi.mock('../src/api/advisory-council.js', () => ({
  acknowledgeAdvisoryCouncilDriftAlert: (...args: unknown[]) => mockAckDriftAlert(...args),
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => mockFetchCouncilConfig(...args),
}));

vi.mock('../src/hooks/useAgentAvailability.js', () => ({
  useAgentAvailability: () => ({
    detecting: false,
    availability: { 'claude-code-sdk': { installed: true, loggedIn: true } },
    installStates: {},
    refresh: vi.fn(),
    installAgent: vi.fn(),
  }),
  probeAgentAvailability: async () => ({ 'claude-code-sdk': { installed: true, loggedIn: true } }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

import { OpcHubModal } from '../src/components/opc/OpcHubModal.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { __resetOrgDispatchesStoreForTests, applyOrgDispatchesSnapshot } from '../src/stores/org-dispatches-store.js';
import {
  __resetOpcHubStoreForTests,
  notifyOpcSkillsChanged,
  registerOpcAppBridge,
  saveOpcBlueprintPref,
  upsertOpcOwnerAlert,
} from '../src/stores/opc-hub-store.js';
import {
  __resetAdvisoryCouncilStoreForTests,
  setAdvisoryCouncilConfig,
  setAdvisoryCouncilDriftAlertUpdate,
} from '../src/stores/advisory-council-store.js';
import { __resetOpcCouncilHydrationCacheForTests } from '../src/components/opc/OpcDepartmentCouncilSummary.js';

function makeUnit(id: string, parentId: string | null, name: string, sessionKey: string | null): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId === null ? ORG_UNIT_KINDS.GROUP : ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: sessionKey ? 'srv-1' : null,
    headSessionKey: sessionKey,
    identityContent: parentId === null ? 'Initial company rule' : 'Sales duties',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('OpcCompanyDashboard inside OpcHubModal', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    __resetOrgDispatchesStoreForTests();
    __resetOpcHubStoreForTests();
    __resetAdvisoryCouncilStoreForTests();
    __resetOpcCouncilHydrationCacheForTests();
    mockUpdateUnit.mockReset();
    mockUpsertBinding.mockReset();
    mockAckDriftAlert.mockReset();
    mockFetchCouncilConfig.mockReset();
    mockFetchCouncilConfig.mockResolvedValue({ ok: true, config: null });
    mockFetchServerSessions.mockReset();
    mockFetchServerSessions.mockResolvedValue([]);
    mockListSkills.mockReset();
    mockListSkills.mockResolvedValue([]);
    mockListMcp.mockResolvedValue({ servers: [], agents: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders company rules, department cards, task filtering, needs-decision rail, and capability pack panel without raw IDs', async () => {
    const units = [
      makeUnit('u_hq', null, 'CEO Office', 'deck_hq_brain'),
      makeUnit('u_sales', 'u_hq', 'Sales Dept', 'deck_sales_brain'),
      makeUnit('u_ops', 'u_hq', 'Ops Dept', null),
    ];
    applyOrgUnitsSnapshot({ version: 2, updatedAt: 2000, units, bindings: [] }, { accountUserId: 'u1' });

    const dispatches: OrgDispatchRecord[] = [
      {
        id: 'row-1',
        userId: 'u1',
        dispatchId: 'od_secret_raw_123',
        fromUnitId: 'u_hq',
        targetUnitId: 'u_sales',
        targetUnitName: 'Sales Dept',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_hq_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_sales_brain',
        title: 'Prepare Q1 customer deck',
        summary: 'Draft outline and pricing table',
        resultSummary: null,
        taskId: null,
        status: 'dispatched',
        deliveredAt: 2000,
        completedAt: null,
        needsDecision: true,
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        id: 'row-2',
        userId: 'u1',
        dispatchId: 'od_secret_raw_456',
        fromUnitId: 'u_hq',
        targetUnitId: 'u_ops',
        targetUnitName: 'Ops Dept',
        fromServerId: 'srv-1',
        fromSessionKey: 'deck_hq_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_ops_brain',
        title: 'Audit billing ledger',
        summary: 'Check invoices',
        resultSummary: null,
        taskId: null,
        status: 'dispatched',
        deliveredAt: null,
        completedAt: null,
        createdAt: 1000,
        updatedAt: 1500,
      },
    ];
    applyOrgDispatchesSnapshot(dispatches, { accountUserId: 'u1' });
    mockUpdateUnit.mockResolvedValueOnce({
      unit: { ...units[0]!, identityContent: 'Updated rule' },
      snapshot: { version: 3, updatedAt: 3000, units: [{ ...units[0]!, identityContent: 'Updated rule' }, units[1]!, units[2]!], bindings: [] },
    });

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    expect(getByTestId('opc-company-dashboard')).toBeTruthy();

    fireEvent.input(getByTestId('opc-company-rules-input'), { target: { value: 'Updated rule' } });
    fireEvent.click(getByTestId('opc-company-rules-save'));
    await waitFor(() => {
      expect(mockUpdateUnit).toHaveBeenCalledWith('u_hq', { identityContent: 'Updated rule' });
    });

    const runningText = getByTestId('opc-running-tasks-section').textContent ?? '';
    expect(runningText).toContain('Prepare Q1 customer deck');
    expect(runningText).toContain('Audit billing ledger');
    expect(runningText).not.toContain('od_secret_raw_123');
    expect(runningText).not.toContain('deck_sales_brain');

    const decisionsText = getByTestId('opc-decisions-section').textContent ?? '';
    expect(decisionsText).toContain('Prepare Q1 customer deck');
    expect(decisionsText).not.toContain('Audit billing ledger');

    fireEvent.click(getByTestId('opc-task-filter-u_sales'));
    const filteredText = getByTestId('opc-running-tasks-section').textContent ?? '';
    expect(filteredText).toContain('Prepare Q1 customer deck');
    expect(filteredText).not.toContain('Audit billing ledger');

    expect(getByTestId('opc-capability-pack-section')).toBeTruthy();
  });

  it('shows live session state, advisor count, real activate action for standby/stopped depts, alerts without dispatches, persisted blueprint pref, and live skills refresh', async () => {
    const units = [
      makeUnit('u_hq', null, 'CEO Office', 'deck_hq_brain'),
      makeUnit('u_standby', 'u_hq', 'Standby Ops', null),
      makeUnit('u_stopped', 'u_hq', 'Stopped Finance', 'deck_stopped_brain'),
    ];
    applyOrgUnitsSnapshot({ version: 2, updatedAt: 2000, units, bindings: [] }, { accountUserId: 'u1' });
    applyOrgDispatchesSnapshot([], { accountUserId: 'u1' });
    saveOpcBlueprintPref('u_hq', 'ecommerce_store');

    setAdvisoryCouncilConfig(
      'deck_hq_brain',
      {
        defaultVisibility: 'blind',
        timeoutSec: 120,
        updatedAt: 1000,
        slots: [
          { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Advisor 1', agentType: 'claude-code-sdk', model: 'm1', sessionName: 'deck_sub_a1' },
          { slotId: 'slot_2', roleKey: 'critic', roleLabel: 'Advisor 2', agentType: 'codex-sdk', model: 'm2', sessionName: 'deck_sub_a2' },
        ],
      } as never,
      { serverId: 'srv-1', accountUserId: 'u1' },
    );
    mockFetchCouncilConfig.mockImplementation(async (_srv: string, sessionName: string) => (
      sessionName === 'deck_hq_brain'
        ? {
            ok: true,
            config: {
              defaultVisibility: 'blind',
              timeoutSec: 120,
              updatedAt: 1000,
              slots: [
                { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Advisor 1', agentType: 'claude-code-sdk', model: 'm1', sessionName: 'deck_sub_a1' },
                { slotId: 'slot_2', roleKey: 'critic', roleLabel: 'Advisor 2', agentType: 'codex-sdk', model: 'm2', sessionName: 'deck_sub_a2' },
              ],
            },
          }
        : { ok: true, config: null }
    ));

    setAdvisoryCouncilDriftAlertUpdate(
      {
        alertId: 'drift-1',
        sessionName: 'deck_hq_brain',
        driftClass: 'missed_commitment',
        severity: 'high',
        summary: 'Promised invoice follow-up overdue',
        createdAt: 5000,
      } as never,
      { serverId: 'srv-1', accountUserId: 'u1' },
    );
    upsertOpcOwnerAlert({
      id: 'ask-1',
      kind: 'ask_user',
      serverId: 'srv-1',
      sessionName: 'deck_hq_brain',
      title: 'CEO Office',
      summary: 'Approve Q2 budget?',
      createdAt: 6000,
    });

    const sessions = [
      { name: 'deck_hq_brain', state: 'idle' },
      { name: 'deck_stopped_brain', state: 'stopped' },
    ] as unknown as SessionInfo[];

    const onSpawn = vi.fn(async (params: { project: string }) => `deck_${params.project}_brain`);
    const onOpenAdvanced = vi.fn();
    mockUpsertBinding.mockResolvedValue({ binding: null, snapshot: { version: 3, updatedAt: 3000, units, bindings: [] } });
    mockUpdateUnit.mockResolvedValue({ unit: units[1], snapshot: { version: 4, updatedAt: 4000, units, bindings: [] } });
    mockAckDriftAlert.mockResolvedValue({ ok: true });
    mockListSkills.mockResolvedValueOnce([]);
    mockListSkills.mockResolvedValueOnce([{ name: 'pdf-tools', scope: 'global', path: '/tmp/pdf-tools' }]);

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Mac', online: true }]}
        sessions={sessions}
        resolveServerWs={(sid) => ({ connected: true, serverId: sid, onMessage: () => () => {}, sendSessionCommand: vi.fn(), requestSessionList: vi.fn() } as never)}
        onSpawnMainSession={onSpawn}
        onOpenAdvancedManager={onOpenAdvanced}
        onClose={() => {}}
      />,
    );

    // Live statuses & active council summary with seats, mode, and models.
    expect(getByTestId('opc-dept-status-u_hq').textContent).toContain('opcHub.status.ready');
    expect(getByTestId('opc-dept-status-u_standby').textContent).toContain('opcHub.status.standby');
    expect(getByTestId('opc-dept-status-u_stopped').textContent).toContain('opcHub.status.stopped');
    expect(getByTestId('opc-dept-council-u_hq-count').textContent).toContain('"count":2');
    expect(getByTestId('opc-dept-council-u_hq-mode').textContent).toContain('opcHub.councilSummary.blindMode');
    expect(getByTestId('opc-dept-council-u_hq-seats').textContent).toContain('Advisor 1');
    expect(getByTestId('opc-dept-council-u_hq-seats').textContent).toContain('m1');

    // Standby "立即上岗" actually spawns & binds instead of opening advanced manager!
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_standby'));
    await waitFor(() => {
      expect(onSpawn).toHaveBeenCalledTimes(1);
    });
    expect(onOpenAdvanced).not.toHaveBeenCalled();

    // Unacknowledged missed_commitment & ask_user alerts appear even with 0 dispatches!
    const decisionsText = getByTestId('opc-decisions-section').textContent ?? '';
    expect(decisionsText).toContain('Promised invoice follow-up overdue');
    expect(decisionsText).toContain('Approve Q2 budget?');

    // Live skills refresh triggers when notifyOpcSkillsChanged fires.
    const callsBefore = mockListSkills.mock.calls.length;
    expect(callsBefore).toBeGreaterThanOrEqual(1);
    notifyOpcSkillsChanged('srv-1');
    await waitFor(() => {
      expect(mockListSkills.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });

  it('tracks cross-server session status and skills per headServerId without misreporting running remote departments as stopped', async () => {
    const units = [
      makeUnit('u_hq', null, 'CEO Office', 'deck_a_brain'),
      {
        ...makeUnit('u_remote', 'u_hq', 'Remote Sales', 'deck_b_brain'),
        headServerId: 'srv-b',
      },
      {
        ...makeUnit('u_missing_a', 'u_hq', 'Missing Local Ops', 'deck_missing_a'),
        headServerId: 'srv-a',
      },
    ];
    units[0]!.headServerId = 'srv-a';
    applyOrgUnitsSnapshot({ version: 2, updatedAt: 2000, units, bindings: [] }, { accountUserId: 'u1' });
    applyOrgDispatchesSnapshot([], { accountUserId: 'u1' });

    const jumpSpy = vi.fn();
    registerOpcAppBridge({ jumpToSession: jumpSpy });

    // Server A has only deck_a_brain running; Server B has deck_b_brain running.
    mockFetchServerSessions.mockImplementation(async (srvId: string) => {
      if (srvId === 'srv-b') return [{ name: 'deck_b_brain', project_name: 'sales', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle' }];
      return [];
    });
    // Server A has 0 skills; Server B has skills installed.
    mockListSkills.mockImplementation(async (srvId: string) => {
      if (srvId === 'srv-b') return [{ name: 'humanizer', scope: 'global', path: '/tmp/h' }, { name: 'pptx', scope: 'global', path: '/tmp/p' }];
      return [];
    });

    const onSpawn = vi.fn(async () => 'deck_should_not_spawn');
    const sessions = [{ name: 'deck_a_brain', state: 'idle' }] as unknown as SessionInfo[];

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-a"
        onlineServers={[
          { id: 'srv-a', name: 'Server A', online: true },
          { id: 'srv-b', name: 'Server B', online: true },
        ]}
        sessions={sessions}
        onSpawnMainSession={onSpawn}
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(getByTestId('opc-dept-status-u_remote').textContent).toContain('opcHub.status.ready');
    });
    expect(getByTestId('opc-dept-status-u_hq').textContent).toContain('opcHub.status.ready');
    expect(getByTestId('opc-dept-status-u_missing_a').textContent).toContain('opcHub.status.stopped');

    // Remote department uses Server B's skills list, NOT Server A's empty list!
    expect(mockListSkills).toHaveBeenCalledWith('srv-b');
    const remoteSkillBadge = getByTestId('opc-dept-skill-badge-u_remote').textContent ?? '';
    expect(remoteSkillBadge).not.toContain('"ready":0');

    // Clicking primary button on running remote dept jumps to Server B (never spawns duplicate).
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_remote'));
    expect(jumpSpy).toHaveBeenCalledWith('srv-b', 'deck_b_brain');
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it('flips stopped remote dept to ready immediately after activation success and recovers from initial session fetch error via Retry', async () => {
    const units = [
      { ...makeUnit('u_hq', null, 'CEO Office', 'deck_a_brain'), headServerId: 'srv-a' },
      { ...makeUnit('u_remote_stopped', 'u_hq', 'Remote Stopped', 'deck_b_brain'), headServerId: 'srv-b' },
      { ...makeUnit('u_remote_err', 'u_hq', 'Remote Err', 'deck_c_brain'), headServerId: 'srv-c' },
    ];
    applyOrgUnitsSnapshot({ version: 2, updatedAt: 2000, units, bindings: [] }, { accountUserId: 'u1' });
    applyOrgDispatchesSnapshot([], { accountUserId: 'u1' });

    const jumpSpy = vi.fn();
    registerOpcAppBridge({ jumpToSession: jumpSpy });

    let srvBActivated = false;
    let srvCFailOnce = true;
    mockFetchServerSessions.mockImplementation(async (srvId: string) => {
      if (srvId === 'srv-b') {
        return srvBActivated
          ? [{ name: 'deck_b_brain', project_name: 'remote', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle' }]
          : [{ name: 'deck_b_brain', project_name: 'remote', role: 'brain', agent_type: 'claude-code-sdk', state: 'stopped' }];
      }
      if (srvId === 'srv-c') {
        if (srvCFailOnce) {
          srvCFailOnce = false;
          throw new Error('Remote timeout');
        }
        return [{ name: 'deck_c_brain', project_name: 'err', role: 'brain', agent_type: 'claude-code-sdk', state: 'idle' }];
      }
      return [];
    });

    const onSpawn = vi.fn(async (params: { serverId: string }) => {
      if (params.serverId === 'srv-b') {
        srvBActivated = true;
        return 'deck_b_brain';
      }
      return 'deck_other';
    });
    mockUpsertBinding.mockResolvedValue({ binding: null, snapshot: { version: 3, updatedAt: 3000, units, bindings: [] } });
    mockUpdateUnit.mockResolvedValue({ unit: units[1], snapshot: { version: 4, updatedAt: 4000, units, bindings: [] } });

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-a"
        onlineServers={[
          { id: 'srv-a', name: 'Server A', online: true },
          { id: 'srv-b', name: 'Server B', online: true },
          { id: 'srv-c', name: 'Server C', online: true },
        ]}
        sessions={[{ name: 'deck_a_brain', state: 'idle' }] as unknown as SessionInfo[]}
        resolveServerWs={(sid) => ({ connected: true, serverId: sid, onMessage: () => () => {}, sendSessionCommand: vi.fn(), requestSessionList: vi.fn() } as never)}
        onSpawnMainSession={onSpawn}
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    // Wait for srv-b to settle as stopped and srv-c to settle as error (with Retry enabled, NOT stuck loading!).
    await waitFor(() => {
      expect(getByTestId('opc-dept-status-u_remote_stopped').textContent).toContain('opcHub.status.stopped');
      expect(getByTestId('opc-dept-status-u_remote_err').textContent).toContain('common.error');
    });
    const retryBtn = getByTestId('opc-dept-primary-btn-u_remote_err') as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.textContent).toContain('common.retry');

    // Retry srv-c fetches status only (never spawns!) and recovers to ready.
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(getByTestId('opc-dept-status-u_remote_err').textContent).toContain('opcHub.status.ready');
    });
    expect(onSpawn).not.toHaveBeenCalled();

    // Activate stopped remote dept on srv-b -> flips to ready & openDepartmentChat, then clicking jumps without spawning again.
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_remote_stopped'));
    await waitFor(() => {
      expect(onSpawn).toHaveBeenCalledTimes(1);
      expect(getByTestId('opc-dept-status-u_remote_stopped').textContent).toContain('opcHub.status.ready');
      expect(getByTestId('opc-dept-primary-btn-u_remote_stopped').textContent).toContain('opcHub.actions.openDepartmentChat');
    });
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_remote_stopped'));
    expect(jumpSpy).toHaveBeenCalledWith('srv-b', 'deck_b_brain');
    expect(onSpawn).toHaveBeenCalledTimes(1);
  });
});
