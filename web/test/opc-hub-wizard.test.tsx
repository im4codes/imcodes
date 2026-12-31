/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitTreeSnapshot } from '@shared/org-units.js';

const mockBatchInit = vi.fn();
const mockUpdateUnit = vi.fn();
const mockUpsertBinding = vi.fn();
const mockListSkills = vi.fn();
const mockRunSkills = vi.fn();
const mockApplyCouncil = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(async () => ({ version: 1, updatedAt: 1, units: [], bindings: [] })),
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
  useAgentAvailability: () => ({
    availability: {
      'codex-sdk': { installed: false },
    },
    detecting: false,
    installStates: {},
    refresh: vi.fn(),
    installAgent: vi.fn(),
  }),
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
import { __resetOpcHubStoreForTests, registerOpcAppBridge } from '../src/stores/opc-hub-store.js';
import { __resetOrgDispatchesStoreForTests } from '../src/stores/org-dispatches-store.js';
import { enterprisePlugin } from '@enterprise';

describe('OpcHubModal & OpcSetupWizard', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    __resetOpcHubStoreForTests();
    __resetOrgDispatchesStoreForTests();
    mockBatchInit.mockReset();
    mockUpdateUnit.mockReset();
    mockUpsertBinding.mockReset();
    mockListSkills.mockReset();
    mockRunSkills.mockReset();
    mockApplyCouncil.mockReset();
  });

  afterEach(() => {
    cleanup();
    (enterprisePlugin as { OrgHubBannerExtension?: unknown }).OrgHubBannerExtension = undefined;
  });

  it('shows 6 OPC blueprints + Blank, preserves template when 0 AIs logged in, launches non-blocking skills, auto-pins workbench, and switches sidebar grouping', async () => {
    const emptySnapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1, units: [], bindings: [] };
    applyOrgUnitsSnapshot(emptySnapshot, { accountUserId: 'u1' });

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
    mockApplyCouncil.mockResolvedValue({ ok: true });
    mockListSkills.mockResolvedValue([]);
    // Simulate skill install network failure — MUST NOT block or fail org launch!
    mockRunSkills.mockResolvedValue({ ok: false, error: 'network_error' });

    const pinSpy = vi.fn();
    const jumpSpy = vi.fn();
    registerOpcAppBridge({ pinTargetsToAggregate: pinSpy, jumpToSession: jumpSpy });

    const spawnedProjects: string[] = [];
    const onSpawn = vi.fn(async (params: { project: string }) => {
      spawnedProjects.push(params.project);
      return `deck_${params.project}_brain`;
    });
    const onOpenAdvanced = vi.fn();
    const onClose = vi.fn();

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main Mac', online: true }]}
        onSpawnMainSession={onSpawn}
        onOpenAdvancedManager={onOpenAdvanced}
        onClose={onClose}
      />,
    );

    // Optional neutral banner slot is hidden when undefined.
    expect(() => getByTestId('opc-hub-banner-slot')).toThrow();

    // Verify all 6 OPC templates + blank custom exist.
    for (const id of ['foreign_trade_soho', 'ecommerce_store', 'content_media', 'consulting_agency', 'indie_saas', 'general_owner', 'blank_custom']) {
      expect(getByTestId(`opc-wizard-blueprint-${id}`)).toBeTruthy();
    }

    // 0 AIs logged in banner shown, template preserved.
    expect(getByTestId('opc-wizard-no-ai-banner')).toBeTruthy();
    fireEvent.click(getByTestId('opc-wizard-blueprint-foreign_trade_soho'));
    fireEvent.input(getByTestId('opc-wizard-company-name'), { target: { value: 'My Trade Co' } });

    // Launch!
    fireEvent.click(getByTestId('opc-wizard-launch-btn'));

    await waitFor(() => {
      expect(mockBatchInit).toHaveBeenCalledTimes(1);
      // Capped at CEO Office + 2 core departments (<=3 sessions total).
      expect(onSpawn).toHaveBeenCalledTimes(3);
      expect(pinSpy).toHaveBeenCalledTimes(1);
    });

    // CEO Office pinned first in Aggregated Workbench!
    const pinnedItems = pinSpy.mock.calls[0]![0] as Array<{ sessionName: string }>;
    expect(pinnedItems).toHaveLength(3);
    expect(pinSpy.mock.calls[0]![1]).toBe(true);

    // Sidebar org-grouping flag enabled.
    expect(localStorage.getItem('imcodes_sidebar_group_by_org:srv-1')).toBe('1');

    // Root council auto-configured.
    expect(mockApplyCouncil).toHaveBeenCalledWith(
      'srv-1',
      expect.objectContaining({ templateId: 'lightweight_1', driftWatchdogMode: 'auto' }),
      undefined,
    );

    // Skill failure is non-blocking and exposes retry button.
    await waitFor(() => {
      expect(getByTestId('opc-wizard-retry-skills')).toBeTruthy();
    });

    // 3 clickable starter prompts rendered.
    expect(getByTestId('opc-wizard-starter-0')).toBeTruthy();
    expect(getByTestId('opc-wizard-starter-1')).toBeTruthy();
    expect(getByTestId('opc-wizard-starter-2')).toBeTruthy();
    fireEvent.click(getByTestId('opc-wizard-starter-0'));
    expect(jumpSpy).toHaveBeenCalledTimes(1);

    // Developer view button fires.
    fireEvent.click(getByTestId('opc-hub-advanced-manager-btn'));
    expect(onOpenAdvanced).toHaveBeenCalledTimes(1);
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
