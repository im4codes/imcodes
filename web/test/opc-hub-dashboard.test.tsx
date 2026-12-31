/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitRecord } from '@shared/org-units.js';
import type { OrgDispatchRecord } from '@shared/org-dispatches.js';

const mockUpdateUnit = vi.fn();
const mockListSkills = vi.fn();
const mockListMcp = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(),
  createOrgUnitApi: vi.fn(),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdateUnit(...args),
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
import { __resetOpcHubStoreForTests } from '../src/stores/opc-hub-store.js';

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
    __resetOrgUnitsStoreForTests();
    __resetOrgDispatchesStoreForTests();
    __resetOpcHubStoreForTests();
    mockUpdateUnit.mockReset();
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

    // Save company rules
    fireEvent.input(getByTestId('opc-company-rules-input'), { target: { value: 'Updated rule' } });
    fireEvent.click(getByTestId('opc-company-rules-save'));
    await waitFor(() => {
      expect(mockUpdateUnit).toHaveBeenCalledWith('u_hq', { identityContent: 'Updated rule' });
    });

    // Running tasks & needs-decision sections never leak raw dispatch IDs or deck_* session keys.
    const runningText = getByTestId('opc-running-tasks-section').textContent ?? '';
    expect(runningText).toContain('Prepare Q1 customer deck');
    expect(runningText).toContain('Audit billing ledger');
    expect(runningText).not.toContain('od_secret_raw_123');
    expect(runningText).not.toContain('deck_sales_brain');

    const decisionsText = getByTestId('opc-decisions-section').textContent ?? '';
    expect(decisionsText).toContain('Prepare Q1 customer deck');
    expect(decisionsText).not.toContain('Audit billing ledger');

    // Filter by Sales Dept
    fireEvent.click(getByTestId('opc-task-filter-u_sales'));
    const filteredText = getByTestId('opc-running-tasks-section').textContent ?? '';
    expect(filteredText).toContain('Prepare Q1 customer deck');
    expect(filteredText).not.toContain('Audit billing ledger');

    // Mounted Industry Capability Pack panel is present
    expect(getByTestId('opc-capability-pack-section')).toBeTruthy();
  });
});
