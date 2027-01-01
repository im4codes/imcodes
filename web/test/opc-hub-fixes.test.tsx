/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitRecord } from '@shared/org-units.js';
import type { SessionInfo } from '../src/types.js';

const mockUpdateUnit = vi.fn();
const mockCreateUnit = vi.fn();
const mockUpsertBinding = vi.fn();
const mockListSkills = vi.fn();
const mockRunSkills = vi.fn();
const mockFetchServerSessions = vi.fn();
const mockAvailabilityState = {
  detecting: false,
  availability: null as Record<string, { installed: boolean; loggedIn: boolean }> | null,
};
const mockCouncilPropsSpy = vi.fn();

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    fetchServerSessions: (...args: unknown[]) => mockFetchServerSessions(...args),
  };
});

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(),
  createOrgUnitApi: (...args: unknown[]) => mockCreateUnit(...args),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdateUnit(...args),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockUpsertBinding(...args),
}));

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: (...args: unknown[]) => mockListSkills(...args),
  runAgentSkills: (...args: unknown[]) => mockRunSkills(...args),
}));

vi.mock('../src/api/agent-mcp.js', () => ({
  listAgentMcp: vi.fn(async () => ({ servers: [], agents: [] })),
}));

vi.mock('../src/api/org-dispatches.js', () => ({
  fetchOrgDispatches: vi.fn(async () => []),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  acknowledgeAdvisoryCouncilDriftAlert: vi.fn(async () => ({ ok: true })),
  fetchAdvisoryCouncilConfig: vi.fn(async () => ({ ok: true, config: null })),
  applyAdvisoryCouncilConfig: vi.fn(async () => ({ ok: true, config: null })),
  removeAdvisoryCouncilSlot: vi.fn(async () => ({ ok: true, config: null })),
}));

vi.mock('../src/hooks/useAgentAvailability.js', () => ({
  useAgentAvailability: () => mockAvailabilityState,
}));

vi.mock('../src/components/AdvisoryCouncilSettingsSection.js', () => ({
  AdvisoryCouncilSettingsSection: (props: Record<string, unknown>) => {
    mockCouncilPropsSpy(props);
    return (
      <div data-testid="mock-council-section">
        <span data-testid="mock-council-model-count">
          {Array.isArray(props.availableModels) ? props.availableModels.length : 0}
        </span>
        <span data-testid="mock-council-brain-agent">{String(props.brainAgentType ?? '')}</span>
        <span data-testid="mock-council-brain-model">{String(props.brainModel ?? '')}</span>
      </div>
    );
  },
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
import { __resetOrgDispatchesStoreForTests } from '../src/stores/org-dispatches-store.js';
import {
  __resetOpcHubStoreForTests,
  notifyOpcAggregateChanged,
  registerOpcAppBridge,
} from '../src/stores/opc-hub-store.js';

function makeUnit(
  id: string,
  parentId: string | null,
  name: string,
  serverId: string | null,
  sessionKey: string | null,
): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId === null ? ORG_UNIT_KINDS.GROUP : ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: serverId,
    headSessionKey: sessionKey,
    identityContent: parentId === null ? 'Chairman rules' : 'Department duties',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('OPC 2.0 Hub portal, wiring, availability, and bridge fixes', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    __resetOrgDispatchesStoreForTests();
    __resetOpcHubStoreForTests();
    mockUpdateUnit.mockReset();
    mockCreateUnit.mockReset();
    mockUpsertBinding.mockReset();
    mockListSkills.mockReset();
    mockRunSkills.mockReset();
    mockFetchServerSessions.mockReset();
    mockCouncilPropsSpy.mockReset();
    mockListSkills.mockResolvedValue([]);
    mockRunSkills.mockResolvedValue({ ok: true });
    mockFetchServerSessions.mockResolvedValue([]);
    mockAvailabilityState.detecting = false;
    mockAvailabilityState.availability = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('portals all 4 quick modals into document.body and closes only the topmost child on Escape', async () => {
    const units = [
      makeUnit('u_hq', null, 'Chairman Office', 'srv-1', 'deck_hq_brain'),
      makeUnit('u_sales', 'u_hq', 'Sales Dept', null, null),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units, bindings: [] }, { accountUserId: 'u1' });
    const onClose = vi.fn();
    const sessions = [{
      name: 'deck_hq_brain',
      project: 'hq',
      role: 'brain',
      state: 'idle',
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-6',
    }] as unknown as SessionInfo[];

    const { getByTestId, queryByTestId, getAllByText } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Host', online: true }]}
        sessions={sessions}
        onOpenAdvancedManager={vi.fn()}
        onClose={onClose}
      />,
    );

    const hubModal = getByTestId('opc-hub-modal');

    // 1. Add Department modal
    fireEvent.click(getByTestId('opc-add-dept-btn'));
    const addModal = getByTestId('opc-add-dept-modal');
    expect(addModal.parentElement).toBe(document.body);
    expect(hubModal.contains(addModal)).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-add-dept-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 2. Edit Department modal
    fireEvent.click(getAllByText('opcHub.actions.editDuty')[0]!);
    const editModal = getByTestId('opc-edit-dept-modal');
    expect(editModal.parentElement).toBe(document.body);
    expect(hubModal.contains(editModal)).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-edit-dept-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Equip Department Skills modal
    fireEvent.click(getAllByText('opcHub.actions.equipSkills')[0]!);
    const equipModal = getByTestId('opc-equip-skills-modal');
    expect(equipModal.parentElement).toBe(document.body);
    expect(hubModal.contains(equipModal)).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-equip-skills-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 4. Council modal (passes live brain identity + non-empty availableModels)
    fireEvent.click(getAllByText('opcHub.actions.configureCouncil')[0]!);
    const councilModal = getByTestId('opc-council-modal');
    expect(councilModal.parentElement).toBe(document.body);
    expect(hubModal.contains(councilModal)).toBe(false);
    expect(getByTestId('mock-council-brain-agent').textContent).toBe('claude-code-sdk');
    expect(getByTestId('mock-council-brain-model').textContent).toBe('claude-sonnet-4-6');
    expect(Number(getByTestId('mock-council-model-count').textContent)).toBeGreaterThan(0);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-council-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Next Escape closes the parent hub modal.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('falls back to rootUnit.headServerId for Equip Skills and shows Activate button in Council modal for standby units', async () => {
    const units = [
      makeUnit('u_hq', null, 'Chairman Office', 'srv-root', 'deck_hq_brain'),
      makeUnit('u_standby', 'u_hq', 'Ops Standby', null, null),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units, bindings: [] }, { accountUserId: 'u1' });
    const fakeWs = {
      connected: true,
      serverId: 'srv-root',
      onMessage: vi.fn(() => () => {}),
      sendSessionCommand: vi.fn(),
      requestSessionList: vi.fn(),
    };
    const spawnSpy = vi.fn(async () => 'deck_ops_standby_brain');
    mockUpsertBinding.mockResolvedValue({ snapshot: { version: 2, updatedAt: 2000, units, bindings: [] } });
    mockUpdateUnit.mockResolvedValue({ snapshot: { version: 3, updatedAt: 3000, units, bindings: [] } });
    mockAvailabilityState.availability = {
      'claude-code-sdk': { installed: false, loggedIn: false },
      'codex-sdk': { installed: true, loggedIn: true },
    };

    const { getByTestId, getAllByText } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId={null}
        onlineServers={[{ id: 'srv-root', name: 'Root Host', online: true }]}
        resolveServerWs={(sid) => (sid === 'srv-root' ? fakeWs as never : null)}
        onSpawnMainSession={spawnSpy}
        onOpenAdvancedManager={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Equip Skills on standby dept MUST fall back to rootUnit.headServerId ('srv-root').
    const equipBtns = getAllByText('opcHub.actions.equipSkills');
    fireEvent.click(equipBtns[1]!);
    const confirmBtn = getByTestId('opc-equip-skills-confirm') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });

    // Council modal on standby dept offers Activate Now CTA and launches with live-usable agent ('codex-sdk').
    const councilBtns = getAllByText('opcHub.actions.configureCouncil');
    fireEvent.click(councilBtns[1]!);
    fireEvent.click(getByTestId('opc-council-activate-btn'));
    await waitFor(() => {
      expect(spawnSpy).toHaveBeenCalledTimes(1);
    });
    expect(spawnSpy.mock.calls[0]![0]).toMatchObject({
      serverId: 'srv-root',
      agentType: 'codex-sdk',
    });
  });

  it('shows pinned state, pins & activates workbench, and closes modal on pin and jump actions', async () => {
    const units = [
      makeUnit('u_hq', null, 'Chairman Office', 'srv-1', 'deck_hq_brain'),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units, bindings: [] }, { accountUserId: 'u1' });
    const pinSpy = vi.fn();
    const jumpSpy = vi.fn();
    let pinned = false;
    registerOpcAppBridge({
      pinTargetsToAggregate: (items, activate) => {
        pinSpy(items, activate);
        pinned = true;
        notifyOpcAggregateChanged();
      },
      isAggregateItemPinned: () => pinned,
      jumpToSession: jumpSpy,
    });
    const onClose = vi.fn();
    const sessions = [{
      name: 'deck_hq_brain',
      project: 'hq',
      role: 'brain',
      state: 'idle',
    }] as unknown as SessionInfo[];

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Host', online: true }]}
        sessions={sessions}
        onOpenAdvancedManager={vi.fn()}
        onClose={onClose}
      />,
    );

    const pinBtn = getByTestId('opc-dept-pin-btn-u_hq');
    expect(pinBtn.textContent).toBe('opcHub.actions.pinToWorkbench');
    fireEvent.click(pinBtn);
    expect(pinSpy).toHaveBeenCalledWith(
      [{ serverId: 'srv-1', sessionName: 'deck_hq_brain', label: 'Chairman Office' }],
      true,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(getByTestId('opc-pin-notice')).toBeTruthy();
      expect(getByTestId('opc-dept-pin-btn-u_hq').textContent).toBe('opcHub.actions.pinnedOpenWorkbench');
    });

    // Clicking Open Chat jumps and closes hub.
    act(() => {
      fireEvent.click(getByTestId('opc-dept-primary-btn-u_hq'));
    });
    expect(jumpSpy).toHaveBeenCalledWith('srv-1', 'deck_hq_brain');
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
