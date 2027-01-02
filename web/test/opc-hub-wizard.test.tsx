/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitTreeSnapshot } from '@shared/org-units.js';
import type { AgentAvailabilityMap } from '@shared/agent-availability.js';
import { WORKSPACE_AGGREGATE_MAX_ITEMS } from '@shared/workspace-aggregate.js';

const mockFetchSnapshot = vi.fn();
const mockBatchInit = vi.fn();
const mockUpdateUnit = vi.fn();
const mockUpsertBinding = vi.fn();
const mockListSkills = vi.fn();
const mockRunSkills = vi.fn();
const mockApplyCouncil = vi.fn();
const mockRefreshAvailability = vi.fn();

const mockWsA = { id: 'ws-a', connected: true, onMessage: vi.fn(() => () => {}), sendSessionCommand: vi.fn(), requestSessionList: vi.fn() };
const mockWsB = { id: 'ws-b', connected: true, onMessage: vi.fn(() => () => {}), sendSessionCommand: vi.fn(), requestSessionList: vi.fn() };
const mockAvailabilityByWs = new Map<unknown, { availability: AgentAvailabilityMap | null; detecting: boolean }>();

let mockAvailability: AgentAvailabilityMap | null = {
  'codex-sdk': { installed: false },
};
let mockDetecting = false;

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: (...args: unknown[]) => mockFetchSnapshot(...args),
  batchInitOrgUnitsApi: (...args: unknown[]) => mockBatchInit(...args),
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

vi.mock('../src/api/advisory-council.js', () => ({
  applyAdvisoryCouncilConfig: (...args: unknown[]) => mockApplyCouncil(...args),
  fetchAdvisoryCouncilConfig: vi.fn(async () => ({ serverId: 'srv-1', sessionName: 'deck_hq_brain', maxAdvisors: 5, config: { slots: [] } })),
  fetchAdvisoryCouncilTemplates: vi.fn(async () => ({ maxAdvisors: 5, templates: [] })),
}));

vi.mock('../src/hooks/useAgentAvailability.js', () => ({
  useAgentAvailability: (ws: unknown) => {
    const scoped = ws ? mockAvailabilityByWs.get(ws) : undefined;
    return {
      availability: scoped ? scoped.availability : mockAvailability,
      detecting: scoped ? scoped.detecting : mockDetecting,
      installStates: {},
      refresh: (...args: unknown[]) => mockRefreshAvailability(...args),
      installAgent: vi.fn(),
    };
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
import {
  __resetOpcHubStoreForTests,
  pinOpcPrimaryTargets,
  readOpcBlueprintPref,
  registerOpcAppBridge,
} from '../src/stores/opc-hub-store.js';
import { __resetOrgDispatchesStoreForTests } from '../src/stores/org-dispatches-store.js';
import { enterprisePlugin } from '@enterprise';

describe('OpcHubModal & OpcSetupWizard', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    __resetOpcHubStoreForTests();
    __resetOrgDispatchesStoreForTests();
    mockFetchSnapshot.mockReset();
    mockFetchSnapshot.mockResolvedValue({ version: 1, updatedAt: 1, units: [], bindings: [] });
    mockBatchInit.mockReset();
    mockUpdateUnit.mockReset();
    mockUpsertBinding.mockReset();
    mockListSkills.mockReset();
    mockRunSkills.mockReset();
    mockApplyCouncil.mockReset();
    mockRefreshAvailability.mockReset();
    mockAvailabilityByWs.clear();
    mockAvailability = { 'codex-sdk': { installed: false } };
    mockDetecting = false;
  });

  afterEach(() => {
    cleanup();
    (enterprisePlugin as { OrgHubBannerExtension?: unknown }).OrgHubBannerExtension = undefined;
  });

  it('distinguishes cold loading and load error from empty tree so configured companies never land in wizard', async () => {
    let resolveDelayed!: (snap: OrgUnitTreeSnapshot) => void;
    mockFetchSnapshot.mockImplementationOnce(
      () => new Promise<OrgUnitTreeSnapshot>((resolve) => { resolveDelayed = resolve; }),
    );

    const { getByTestId, queryByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    // Cold cache must render loading state, NOT the setup wizard.
    expect(getByTestId('opc-hub-loading')).toBeTruthy();
    expect(queryByTestId('opc-setup-wizard')).toBeNull();

    // Delayed non-empty snapshot must open dashboard directly.
    resolveDelayed({
      version: 2,
      updatedAt: 2,
      units: [
        { id: 'u_hq', userId: 'u1', parentId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'Existing Co', icon: null, sortOrder: 0, headServerId: 'srv-1', headSessionKey: 'deck_hq_brain', identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [],
    });

    await waitFor(() => {
      expect(getByTestId('opc-company-dashboard')).toBeTruthy();
    });
    expect(queryByTestId('opc-setup-wizard')).toBeNull();

    // Error state must show Retry button and never fall through to wizard.
    cleanup();
    __resetOrgUnitsStoreForTests();
    mockFetchSnapshot.mockRejectedValueOnce(new Error('Network down'));
    mockFetchSnapshot.mockResolvedValueOnce({ version: 1, updatedAt: 1, units: [], bindings: [] });

    const errView = render(
      <OpcHubModal
        accountUserId="u2"
        selectedServerId="srv-1"
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(errView.getByTestId('opc-hub-load-error')).toBeTruthy();
    });
    expect(errView.queryByTestId('opc-setup-wizard')).toBeNull();

    fireEvent.click(errView.getByTestId('opc-hub-retry-load'));
    await waitFor(() => {
      expect(errView.getByTestId('opc-setup-wizard')).toBeTruthy();
    });
  });

  it('blocks launch when CLI is installed without verified loggedIn=true, while probing/null, and re-probes when switching target server', async () => {
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1, units: [], bindings: [] }, { accountUserId: 'u1' });
    // Binary installed with NO loggedIn field (exact shape returned by bare probeCodex).
    mockAvailability = {
      'codex-sdk': { installed: true },
      'claude-code-sdk': { installed: true, loggedIn: false },
    };

    const { getByTestId, rerender } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[
          { id: 'srv-1', name: 'Main Mac', online: true },
          { id: 'srv-2', name: 'Remote Box', online: true },
        ]}
        ws={mockWsA as never}
        resolveServerWs={(sid) => (sid === 'srv-1' ? mockWsA : sid === 'srv-2' ? mockWsB : null) as never}
        onSpawnMainSession={vi.fn()}
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    // All 6 OPC templates + Blank custom exist.
    for (const id of ['foreign_trade_soho', 'ecommerce_store', 'content_media', 'consulting_agency', 'indie_saas', 'general_owner', 'blank_custom']) {
      expect(getByTestId(`opc-wizard-blueprint-${id}`)).toBeTruthy();
    }

    fireEvent.click(getByTestId('opc-wizard-blueprint-foreign_trade_soho'));
    expect(getByTestId('opc-wizard-no-ai-banner')).toBeTruthy();
    expect((getByTestId('opc-wizard-launch-btn') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(getByTestId('opc-wizard-refresh-ai-btn'));
    expect(mockRefreshAvailability).toHaveBeenCalledWith(true);
    expect(mockBatchInit).not.toHaveBeenCalled();

    // Unknown/loading (availability === null) must also block launch.
    mockAvailabilityByWs.set(mockWsA, { availability: null, detecting: true });
    mockAvailabilityByWs.set(mockWsB, { availability: { 'codex-sdk': { installed: true, loggedIn: false } }, detecting: false });
    rerender(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[
          { id: 'srv-1', name: 'Main Mac', online: true },
          { id: 'srv-2', name: 'Remote Box', online: true },
        ]}
        ws={mockWsA as never}
        resolveServerWs={(sid) => (sid === 'srv-1' ? mockWsA : sid === 'srv-2' ? mockWsB : null) as never}
        onSpawnMainSession={vi.fn()}
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );
    expect(getByTestId('opc-wizard-probing-banner')).toBeTruthy();
    expect((getByTestId('opc-wizard-launch-btn') as HTMLButtonElement).disabled).toBe(true);

    // Server A is logged in; switching target dropdown to Server B (0 logged in) must invalidate Server A and block launch!
    mockAvailabilityByWs.set(mockWsA, { availability: { 'codex-sdk': { installed: true, loggedIn: true } }, detecting: false });
    rerender(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[
          { id: 'srv-1', name: 'Main Mac', online: true },
          { id: 'srv-2', name: 'Remote Box', online: true },
        ]}
        ws={mockWsA as never}
        resolveServerWs={(sid) => (sid === 'srv-1' ? mockWsA : sid === 'srv-2' ? mockWsB : null) as never}
        onSpawnMainSession={vi.fn()}
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );
    expect((getByTestId('opc-wizard-launch-btn') as HTMLButtonElement).disabled).toBe(false);

    const serverSelect = getByTestId('opc-wizard-server-select') as HTMLSelectElement;
    serverSelect.value = 'srv-2';
    serverSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(getByTestId('opc-wizard-no-ai-banner')).toBeTruthy();
      expect((getByTestId('opc-wizard-launch-btn') as HTMLButtonElement).disabled).toBe(true);
    });
    expect(mockBatchInit).not.toHaveBeenCalled();
  });

  it('auto-selects non-first logged-in SDK, configures 2-seat council, pins workbench, saves blueprint pref, and finalizes after root retry', async () => {
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1, units: [], bindings: [] }, { accountUserId: 'u1' });
    // First SDK (codex-sdk) is installed with loggedIn=false; second SDK (claude-code-sdk) has loggedIn=true.
    mockAvailability = {
      'codex-sdk': { installed: true, loggedIn: false },
      'claude-code-sdk': { installed: true, loggedIn: true },
    };

    const createdUnits = [
      { id: 'u_hq', userId: 'u1', parentId: null, kind: ORG_UNIT_KINDS.GROUP, name: 'My Trade Co', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
      { id: 'u_sales', userId: 'u1', parentId: 'u_hq', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Sales', icon: null, sortOrder: 10, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
      { id: 'u_quote', userId: 'u1', parentId: 'u_hq', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Quote', icon: null, sortOrder: 20, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
      { id: 'u_docs', userId: 'u1', parentId: 'u_hq', kind: ORG_UNIT_KINDS.DEPARTMENT, name: 'Docs', icon: null, sortOrder: 30, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
    ];
    const snapAfterInit: OrgUnitTreeSnapshot = { version: 2, updatedAt: 2, units: createdUnits, bindings: [] };

    mockBatchInit.mockResolvedValueOnce({
      createdByRefId: { hq: 'u_hq', outbound_sales: 'u_sales', sourcing_quote: 'u_quote', docs_logistics_risk: 'u_docs' },
      snapshot: snapAfterInit,
    });
    mockUpsertBinding.mockResolvedValue({ binding: null, snapshot: snapAfterInit });
    mockUpdateUnit.mockResolvedValue({ unit: createdUnits[0], snapshot: snapAfterInit });
    mockApplyCouncil.mockResolvedValue({
      ok: true,
      config: {
        templateId: 'general_3',
        defaultVisibility: 'blind',
        timeoutSec: 120,
        updatedAt: 1000,
        slots: [
          { slotId: 's1', roleKey: 'architect', roleLabel: 'Architecture Advisor', agentType: 'claude-code-sdk', model: 'sonnet', sessionName: 'deck_sub_arch' },
          { slotId: 's2', roleKey: 'risk_auditor', roleLabel: 'Risk Advisor', agentType: 'codex-sdk', model: 'gpt-6.2-sol', sessionName: 'deck_sub_risk' },
          { slotId: 's3', roleKey: 'pragmatist', roleLabel: 'Execution Advisor', agentType: 'agy-sdk', model: 'gemini-4-hydrogen-high', sessionName: 'deck_sub_exec' },
        ],
      },
    });
    mockListSkills.mockResolvedValue([]);
    mockRunSkills.mockResolvedValue({ ok: false, error: 'network_error' });

    const pinSpy = vi.fn();
    const jumpSpy = vi.fn();
    registerOpcAppBridge({ pinTargetsToAggregate: pinSpy, jumpToSession: jumpSpy });

    // Fail root spawn (first call) to verify retry finalization (council + pin + blueprint pref + starters).
    let spawnAttempt = 0;
    const spawnedAgentTypes: string[] = [];
    const onSpawn = vi.fn(async (params: { project: string; agentType: string }) => {
      spawnedAgentTypes.push(params.agentType);
      spawnAttempt += 1;
      if (spawnAttempt === 1) throw new Error('Transient spawn timeout');
      return `deck_${params.project}_brain`;
    });

    const onOpenAdvanced = vi.fn();
    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Mac', online: true }]}
        ws={mockWsA as never}
        resolveServerWs={() => mockWsA as never}
        onSpawnMainSession={onSpawn}
        onOpenAdvancedManager={onOpenAdvanced}
        onClose={() => {}}
      />,
    );

    expect((getByTestId('opc-wizard-launch-btn') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(getByTestId('opc-wizard-blueprint-foreign_trade_soho'));
    fireEvent.input(getByTestId('opc-wizard-company-name'), { target: { value: 'My Trade Co' } });
    fireEvent.click(getByTestId('opc-wizard-launch-btn'));

    // First root attempt fails, wait for launch batch to settle so retry button is enabled, and council has NOT been configured yet.
    await waitFor(() => {
      const retryBtn = getByTestId('opc-wizard-retry-hq') as HTMLButtonElement;
      expect(retryBtn.disabled).toBe(false);
    });
    expect(mockApplyCouncil).not.toHaveBeenCalled();
    expect(spawnedAgentTypes.every((t) => t === 'claude-code-sdk')).toBe(true);

    // Retry failed root node — must complete council (3-seat general_3), workbench pin (CEO Office first!), blueprint pref, starters!
    fireEvent.click(getByTestId('opc-wizard-retry-hq'));

    await waitFor(() => {
      expect(mockApplyCouncil).toHaveBeenCalledWith(
        'srv-1',
        expect.objectContaining({ templateId: 'general_3', driftWatchdogMode: 'auto' }),
        undefined,
      );
      const latestPinCall = pinSpy.mock.calls[pinSpy.mock.calls.length - 1];
      expect(latestPinCall).toBeTruthy();
      const pinnedItems = latestPinCall![0] as Array<{ sessionName: string; label?: string }>;
      expect(pinnedItems).toHaveLength(3);
      expect(pinnedItems[0]?.label).toBe('My Trade Co');
      expect(latestPinCall![1]).toBe(true);
    });
    expect(localStorage.getItem('imcodes_sidebar_group_by_org:srv-1')).toBe('1');
    expect(readOpcBlueprintPref('u_hq')).toBe('foreign_trade_soho');

    await waitFor(() => {
      expect(getByTestId('opc-wizard-retry-skills')).toBeTruthy();
      const councilBox = getByTestId('opc-wizard-council-summary');
      expect(councilBox.getAttribute('data-visibility')).toBe('blind');
      expect(councilBox.getAttribute('data-seat-count')).toBe('3');
      // Mock t() returns key names; built-in English role labels must route through t('advisoryCouncil.roles.*').
      expect(getByTestId('opc-wizard-council-summary-seats').textContent).toContain('advisoryCouncil.roles.architect');
      expect(getByTestId('opc-wizard-council-summary-seats').textContent).toContain('gpt-6.2-sol');
    });

    expect(getByTestId('opc-wizard-starter-0')).toBeTruthy();
    fireEvent.click(getByTestId('opc-wizard-starter-0'));
    expect(jumpSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(getByTestId('opc-hub-advanced-manager-btn'));
    expect(onOpenAdvanced).toHaveBeenCalledTimes(1);
  });

  it('pinOpcPrimaryTargets places CEO Office first, preserves existing unrelated tabs, deduplicates, and respects max capacity', () => {
    const existing = [
      { serverId: 'srv-1', sessionName: 'deck_unrelated_1', addedAt: 1 },
      { serverId: 'srv-1', sessionName: 'deck_dept_a', addedAt: 2 },
      { serverId: 'srv-1', sessionName: 'deck_unrelated_2', addedAt: 3 },
    ];
    const merged = pinOpcPrimaryTargets(
      existing,
      [
        { serverId: 'srv-1', sessionName: 'deck_hq_brain', label: 'CEO Office' },
        { serverId: 'srv-1', sessionName: 'deck_dept_a', label: 'Dept A' },
      ],
      null,
    );
    expect(merged.map((m) => m.sessionName)).toEqual([
      'deck_hq_brain',
      'deck_dept_a',
      'deck_unrelated_1',
      'deck_unrelated_2',
    ]);

    // When already at full capacity with unrelated items, never evict user's existing tabs.
    const fullExisting = Array.from({ length: WORKSPACE_AGGREGATE_MAX_ITEMS }, (_, i) => ({
      serverId: 'srv-1',
      sessionName: `deck_existing_${i}`,
      addedAt: i + 1,
    }));
    const fullMerged = pinOpcPrimaryTargets(
      fullExisting,
      [{ serverId: 'srv-1', sessionName: 'deck_hq_brain' }],
      null,
    );
    expect(fullMerged).toHaveLength(WORKSPACE_AGGREGATE_MAX_ITEMS);
    expect(fullMerged.map((m) => m.sessionName)).toEqual(fullExisting.map((m) => m.sessionName));

    // Exact Round 2 P0 #3 counterexample: maxItems=2, existing=[other, core], targets=[ceo, core]
    // MUST preserve both existing items ([core, other]) and NEVER drop core.
    const partialCapMerged = pinOpcPrimaryTargets(
      [
        { serverId: 'srv-1', sessionName: 'deck_other', addedAt: 1 },
        { serverId: 'srv-1', sessionName: 'deck_core', addedAt: 2 },
      ],
      [
        { serverId: 'srv-1', sessionName: 'deck_ceo' },
        { serverId: 'srv-1', sessionName: 'deck_core' },
      ],
      null,
      2,
    );
    expect(partialCapMerged.map((m) => m.sessionName)).toEqual(['deck_core', 'deck_other']);
  });

  it('renders optional enterprise OrgHubBannerExtension slot when supplied', () => {
    const openConsole = vi.fn();
    registerOpcAppBridge({ openEnterpriseConsole: openConsole });
    (enterprisePlugin as { OrgHubBannerExtension?: unknown }).OrgHubBannerExtension = ({ onOpenConsole }: { onOpenConsole?: () => void }) => (
      <button type="button" data-testid="custom-banner-btn" onClick={onOpenConsole}>Banner</button>
    );

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    expect(getByTestId('opc-hub-banner-slot')).toBeTruthy();
    fireEvent.click(getByTestId('custom-banner-btn'));
    expect(openConsole).toHaveBeenCalledTimes(1);
  });
});
