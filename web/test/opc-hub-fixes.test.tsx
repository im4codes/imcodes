/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitRecord } from '@shared/org-units.js';
import type { SessionInfo } from '../src/types.js';

const mockUpdateUnit = vi.fn();
const mockCreateUnit = vi.fn();
const mockUpsertBinding = vi.fn();
const mockListSkills = vi.fn();
const mockRunSkills = vi.fn();
const mockFetchServerSessions = vi.fn();
const mockApplyCouncil = vi.fn();
const mockFetchCouncil = vi.fn();

const mockWsAvailability = new WeakMap<object, { detecting: boolean; availability: Record<string, { installed: boolean; loggedIn: boolean }> | null }>();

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
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => mockFetchCouncil(...args),
  applyAdvisoryCouncilConfig: (...args: unknown[]) => mockApplyCouncil(...args),
  removeAdvisoryCouncilSlot: vi.fn(async () => ({ ok: true, config: null })),
}));

vi.mock('../src/hooks/useAgentAvailability.js', () => ({
  useAgentAvailability: (ws: object | null) => {
    if (!ws) return { detecting: false, probeFailed: false, availability: null, installStates: {}, refresh: vi.fn(), installAgent: vi.fn() };
    const entry = mockWsAvailability.get(ws) ?? { detecting: false, availability: null };
    return { ...entry, probeFailed: false, installStates: {}, refresh: vi.fn(), installAgent: vi.fn() };
  },
  probeAgentAvailability: async (ws: object | null) => {
    if (!ws) return null;
    return mockWsAvailability.get(ws)?.availability ?? null;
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
import { buildDepartmentCouncilContext } from '../src/components/opc/opc-council-models.js';
import { resolveDepartmentTargetServerId } from '../src/components/opc/opc-target-server.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { __resetOrgDispatchesStoreForTests } from '../src/stores/org-dispatches-store.js';
import {
  __resetOpcHubStoreForTests,
  notifyOpcAggregateChanged,
  pinOpcPrimaryTargets,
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

function makeWs(serverId: string) {
  return {
    connected: true,
    serverId,
    onMessage: vi.fn(() => () => {}),
    sendSessionCommand: vi.fn(),
    requestSessionList: vi.fn(),
  };
}

describe('OPC 2.0 Hub Round 2 — portal, target-server consistency, real council & pin state', () => {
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
    mockApplyCouncil.mockReset();
    mockFetchCouncil.mockReset();
    mockListSkills.mockResolvedValue([]);
    mockRunSkills.mockResolvedValue({ ok: true });
    mockFetchServerSessions.mockResolvedValue([]);
    mockFetchCouncil.mockResolvedValue({ ok: true, config: null });
    mockApplyCouncil.mockResolvedValue({ ok: true, config: null });
  });

  afterEach(() => {
    cleanup();
  });

  it('portals all 4 quick modals into document.body and closes only topmost child on Escape', async () => {
    const units = [
      makeUnit('u_hq', null, 'Chairman Office', 'srv-1', 'deck_hq_brain'),
      makeUnit('u_sales', 'u_hq', 'Sales Dept', null, null),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units, bindings: [] }, { accountUserId: 'u1' });
    const ws1 = makeWs('srv-1');
    mockWsAvailability.set(ws1, {
      detecting: false,
      availability: {
        'claude-code-sdk': { installed: true, loggedIn: true },
        'codex-sdk': { installed: true, loggedIn: true },
      },
    });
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
        resolveServerWs={(sid) => (sid === 'srv-1' ? ws1 as never : null)}
        onOpenAdvancedManager={vi.fn()}
        onClose={onClose}
      />,
    );

    const hubModal = getByTestId('opc-hub-modal');

    // 1. Add Department
    fireEvent.click(getByTestId('opc-add-dept-btn'));
    expect(getByTestId('opc-add-dept-modal').parentElement).toBe(document.body);
    expect(hubModal.contains(getByTestId('opc-add-dept-modal'))).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-add-dept-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 2. Edit Department
    fireEvent.click(getAllByText('opcHub.actions.editDuty')[0]!);
    expect(getByTestId('opc-edit-dept-modal').parentElement).toBe(document.body);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-edit-dept-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Equip Department Skills
    fireEvent.click(getAllByText('opcHub.actions.equipSkills')[0]!);
    expect(getByTestId('opc-equip-skills-modal').parentElement).toBe(document.body);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-equip-skills-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 4. Real AdvisoryCouncilSettingsSection (no mock!) inside Council modal
    fireEvent.click(getAllByText('opcHub.actions.configureCouncil')[0]!);
    const councilModal = getByTestId('opc-council-modal');
    expect(councilModal.parentElement).toBe(document.body);
    await waitFor(() => {
      expect(mockFetchCouncil).toHaveBeenCalledWith('srv-1', 'deck_hq_brain', null, { includeIdentities: true });
    });
    expect(queryByTestId('opc-council-models-empty')).toBeNull();
    expect(queryByTestId('opc-council-models-loading')).toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByTestId('opc-council-modal')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Next Escape closes parent Hub modal
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('unifies target server A/B resolution between Activate and Equip Skills, acquires cold WS, releases it, and blocks spawn on null/empty availability', async () => {
    const rootB = makeUnit('u_hq', null, 'Chairman Office', 'srv-b', 'deck_hq_brain');
    const standby = makeUnit('u_standby', 'u_hq', 'Ops Standby', null, null);
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units: [rootB, standby], bindings: [] }, { accountUserId: 'u1' });

    const onlineServers = [
      { id: 'srv-a', name: 'Host A', online: true },
      { id: 'srv-b', name: 'Host B', online: true },
    ];
    expect(resolveDepartmentTargetServerId({ unit: standby, rootUnit: rootB, selectedServerId: 'srv-a', onlineServers })).toBe('srv-b');

    const wsA = makeWs('srv-a');
    const wsB = makeWs('srv-b');
    const releaseB = vi.fn();
    mockWsAvailability.set(wsA, { detecting: false, availability: { 'claude-code-sdk': { installed: true, loggedIn: true } } });
    mockWsAvailability.set(wsB, { detecting: false, availability: { 'claude-code-sdk': { installed: false, loggedIn: false }, 'codex-sdk': { installed: true, loggedIn: true } } });

    const spawnSpy = vi.fn(async () => 'deck_ops_standby_brain');
    mockUpsertBinding.mockResolvedValue({ snapshot: { version: 2, updatedAt: 2000, units: [rootB, standby], bindings: [] } });
    mockUpdateUnit.mockResolvedValue({ snapshot: { version: 3, updatedAt: 3000, units: [rootB, standby], bindings: [] } });

    const { getByTestId, getAllByText } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-a"
        onlineServers={onlineServers}
        resolveServerWs={(sid) => (sid === 'srv-a' ? wsA as never : null)}
        acquireServerWs={async (sid) => (sid === 'srv-b' ? { ws: wsB as never, release: releaseB } : { ws: null, release: () => {} })}
        onSpawnMainSession={spawnSpy}
        onOpenAdvancedManager={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 1. Activate standby unit when selectedServerId='srv-a' and rootUnit='srv-b' MUST target srv-b, probe wsB, use codex-sdk, and release transient wsB!
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_standby'));
    await waitFor(() => {
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(releaseB).toHaveBeenCalledTimes(1);
    });
    expect(spawnSpy.mock.calls[0]![0]).toMatchObject({ serverId: 'srv-b', agentType: 'codex-sdk' });

    // 2. Equip Skills on standby unit also targets srv-b (not srv-a).
    fireEvent.click(getAllByText('opcHub.actions.equipSkills')[1]!);
    const confirmBtn = getByTestId('opc-equip-skills-confirm') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });

    // 3. When availability confirms 0 usable agents, spawn MUST be blocked with noAiLoggedInHint!
    spawnSpy.mockClear();
    mockWsAvailability.set(wsB, { detecting: false, availability: { 'claude-code-sdk': { installed: false, loggedIn: false }, 'codex-sdk': { installed: true, loggedIn: false } } });
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_standby'));
    await waitFor(() => {
      expect(document.body.textContent).toContain('opcHub.wizard.noAiLoggedInHint');
    });
    expect(spawnSpy).not.toHaveBeenCalled();

    // 4. When availability probe returns null (still detecting / failed), spawn MUST be blocked!
    mockWsAvailability.set(wsB, { detecting: true, availability: null });
    fireEvent.click(getByTestId('opc-dept-primary-btn-u_standby'));
    await waitFor(() => {
      expect(spawnSpy).not.toHaveBeenCalled();
    });
  });

  it('prevents cross-host same-name session collision and never falls back to static models when confirmed empty', () => {
    const unitOnB = makeUnit('u_hq', null, 'Chairman B', 'srv-b', 'deck_hq_brain');
    const serverBSessions = [
      { name: 'deck_hq_brain', state: 'idle', agentType: 'codex-sdk', activeModel: 'gpt-5.4' },
    ];
    const readyCtx = buildDepartmentCouncilContext({
      unit: unitOnB,
      serverSessions: serverBSessions,
      availability: {
        'claude-code-sdk': { installed: false, loggedIn: false },
        'codex-sdk': { installed: true, loggedIn: true },
      },
      hasHostConnection: true,
    });
    expect(readyCtx.brainAgentType).toBe('codex-sdk');
    expect(readyCtx.brainModel).toBe('gpt-5.4');
    expect(readyCtx.availabilityStatus).toBe('ready');
    expect(readyCtx.availableModels.every((m) => m.agentType === 'codex-sdk')).toBe(true);

    // Zero usable agents -> MUST return empty array & 'empty' status (no static fallback!).
    const emptyCtx = buildDepartmentCouncilContext({
      unit: unitOnB,
      serverSessions: serverBSessions,
      availability: {
        'claude-code-sdk': { installed: false, loggedIn: false },
        'codex-sdk': { installed: true, loggedIn: false },
      },
      hasHostConnection: true,
    });
    expect(emptyCtx.availabilityStatus).toBe('empty');
    expect(emptyCtx.availableModels).toEqual([]);

    // Still loading -> 'loading' status & empty list.
    const loadingCtx = buildDepartmentCouncilContext({
      unit: unitOnB,
      serverSessions: serverBSessions,
      availability: null,
      availabilityDetecting: true,
      hasHostConnection: true,
    });
    expect(loadingCtx.availabilityStatus).toBe('loading');
    expect(loadingCtx.availableModels).toEqual([]);

    // No host WS connection -> 'unavailable' status & empty list.
    const unavailCtx = buildDepartmentCouncilContext({
      unit: unitOnB,
      serverSessions: serverBSessions,
      availability: null,
      availabilityDetecting: false,
      hasHostConnection: false,
    });
    expect(unavailCtx.availabilityStatus).toBe('unavailable');
    expect(unavailCtx.availableModels).toEqual([]);
  });

  it('tracks pinned workbench state across reopen without duplicating entries', () => {
    const units = [makeUnit('u_hq', null, 'Chairman Office', 'srv-1', 'deck_hq_brain')];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units, bindings: [] }, { accountUserId: 'u1' });
    let items: ReturnType<typeof pinOpcPrimaryTargets> = [];
    registerOpcAppBridge({
      pinTargetsToAggregate: (targets) => {
        items = pinOpcPrimaryTargets(items, targets);
        notifyOpcAggregateChanged();
      },
      isAggregateItemPinned: (sid, sname) => items.some((i) => i.serverId === sid && i.sessionName === sname),
    });
    const onClose = vi.fn();
    const sessions = [{ name: 'deck_hq_brain', project: 'hq', role: 'brain', state: 'idle' }] as unknown as SessionInfo[];

    const first = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Host', online: true }]}
        sessions={sessions}
        onOpenAdvancedManager={vi.fn()}
        onClose={onClose}
      />,
    );
    expect(first.getByTestId('opc-dept-pin-btn-u_hq').textContent).toBe('opcHub.actions.pinToWorkbench');
    fireEvent.click(first.getByTestId('opc-dept-pin-btn-u_hq'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(items).toHaveLength(1);
    first.unmount();

    // Reopen Hub -> shows pinned state and clicking again does NOT duplicate!
    const second = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Host', online: true }]}
        sessions={sessions}
        onOpenAdvancedManager={vi.fn()}
        onClose={onClose}
      />,
    );
    expect(second.getByTestId('opc-dept-pin-btn-u_hq').textContent).toBe('opcHub.actions.pinnedOpenWorkbench');
    fireEvent.click(second.getByTestId('opc-dept-pin-btn-u_hq'));
    expect(items).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
