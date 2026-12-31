/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_BINDING_TARGET_TYPES, ORG_UNIT_KINDS, type OrgUnitBinding, type OrgUnitRecord } from '@shared/org-units.js';
import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(async () => ({ version: 1, updatedAt: 1, units: [], bindings: [] })),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

import { resolveOrgUnitForTask } from '../src/components/opc/org-unit-attribution.js';
import { SessionTree } from '../src/components/SessionTree.js';
import { TaskPairStatusPanel } from '../src/components/TaskPairStatusPanel.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { closeOrgUnitsModals, useOrgUnitsModalState } from '../src/stores/org-units-modal-store.js';
import { __resetOpcHubStoreForTests } from '../src/stores/opc-hub-store.js';
import { renderHook } from '@testing-library/preact';

function makeUnit(id: string, name: string): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId: null,
    kind: ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeBinding(unitId: string, targetType: string, targetKey: string): OrgUnitBinding {
  return {
    id: `${unitId}:${targetType}:${targetKey}`,
    userId: 'u1',
    unitId,
    targetType: targetType as OrgUnitBinding['targetType'],
    targetKey,
    createdAt: 1,
  };
}

describe('Round 2 OPC attribution, empty sidebar entry, and TaskPairStatusPanel filters', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    closeOrgUnitsModals();
    __resetOpcHubStoreForTests();
  });

  afterEach(() => {
    cleanup();
  });

  it('resolveOrgUnitForTask prioritizes session > canonicalProjectKey (skipping local/) > projectKey', () => {
    const units = [
      makeUnit('u_session', 'Session Dept'),
      makeUnit('u_canon', 'Canonical Dept'),
      makeUnit('u_plain', 'Plain Dept'),
    ];
    const bindings = [
      makeBinding('u_session', ORG_UNIT_BINDING_TARGET_TYPES.SESSION, 'srv-1:deck_alpha_brain'),
      makeBinding('u_canon', ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, 'github.com/acme/repo'),
      makeBinding('u_plain', ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, 'plain-proj'),
    ];

    expect(
      resolveOrgUnitForTask(
        {
          serverId: 'srv-1',
          sessionName: 'deck_alpha_brain',
          canonicalProjectKey: 'github.com/acme/repo',
          projectKey: 'plain-proj',
        },
        units,
        bindings,
      ),
    ).toEqual({ id: 'u_session', name: 'Session Dept' });

    expect(
      resolveOrgUnitForTask(
        {
          serverId: 'srv-1',
          sessionName: 'deck_other_brain',
          canonicalProjectKey: 'github.com/acme/repo',
          projectKey: 'plain-proj',
        },
        units,
        bindings,
      ),
    ).toEqual({ id: 'u_canon', name: 'Canonical Dept' });

    // local/ canonical key must be skipped when an explicit projectKey exists.
    expect(
      resolveOrgUnitForTask(
        {
          serverId: 'srv-1',
          sessionName: 'deck_other_brain',
          canonicalProjectKey: 'local/srv-1/plain-proj',
          projectKey: 'plain-proj',
        },
        units,
        bindings,
      ),
    ).toEqual({ id: 'u_plain', name: 'Plain Dept' });
  });

  it('keeps OPC Hub entry button visible when SessionTree has zero sessions', () => {
    const { result: modalState } = renderHook(() => useOrgUnitsModalState());
    expect(modalState.current.opcHubOpen).toBe(false);

    const { getByTestId } = render(
      <SessionTree
        sessions={[]}
        subSessions={[]}
        activeSession={null}
        onSelectSession={() => {}}
        onSelectSubSession={() => {}}
        onNewSession={() => {}}
        onCloseSession={() => {}}
      />,
    );

    const btn = getByTestId('session-tree-opc-hub-btn');
    expect(btn).toBeTruthy();
    fireEvent.click(btn);
    expect(modalState.current.opcHubOpen).toBe(true);
  });

  it('renders department badges and working department filter chips in TaskPairStatusPanel', async () => {
    const units = [
      makeUnit('u_sales', 'Sales Dept'),
      makeUnit('u_eng', 'Eng Dept'),
    ];
    const bindings = [
      makeBinding('u_sales', ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, 'github.com/acme/sales'),
      makeBinding('u_eng', ORG_UNIT_BINDING_TARGET_TYPES.SESSION, 'srv-1:deck_eng_brain'),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1, units, bindings }, { accountUserId: 'u1' });

    const events = [
      {
        eventId: 'ev-1',
        sessionId: 'deck_sales_brain',
        ts: 1000,
        seq: 1,
        type: TASK_PAIR_TIMELINE_EVENT,
        source: 'daemon' as const,
        confidence: 'high' as const,
        payload: {
          taskId: 'tsk_sales_1',
          title: 'Build quote sheet',
          toStatus: 'working',
          canonicalProjectKey: 'github.com/acme/sales',
          projectName: 'sales',
          executor: 'deck_sales_exec',
          auditor: 'none',
        },
      },
      {
        eventId: 'ev-2',
        sessionId: 'deck_eng_brain',
        ts: 2000,
        seq: 2,
        type: TASK_PAIR_TIMELINE_EVENT,
        source: 'daemon' as const,
        confidence: 'high' as const,
        payload: {
          taskId: 'tsk_eng_1',
          title: 'Fix login retry',
          toStatus: 'working',
          brain: 'deck_eng_brain',
          executor: 'deck_eng_exec',
          auditor: 'none',
        },
      },
    ];

    const { getByTestId, queryByText } = render(
      <TaskPairStatusPanel
        events={events}
        visible={true}
        serverId="srv-1"
        accountUserId="u1"
      />,
    );

    await waitFor(() => {
      expect(getByTestId('task-pair-dept-filters')).toBeTruthy();
    });

    const rowsTextBefore = getByTestId('task-pair-status-rows').textContent ?? '';
    expect(rowsTextBefore).toContain('Build quote sheet');
    expect(rowsTextBefore).toContain('Fix login retry');
    expect(rowsTextBefore).toContain('Sales Dept');
    expect(rowsTextBefore).toContain('Eng Dept');

    fireEvent.click(getByTestId('task-pair-dept-filter-u_sales'));
    expect(queryByText('Build quote sheet')).toBeTruthy();
    expect(queryByText('Fix login retry')).toBeNull();

    fireEvent.click(getByTestId('task-pair-dept-filter-all'));
    expect(queryByText('Build quote sheet')).toBeTruthy();
    expect(queryByText('Fix login retry')).toBeTruthy();
  });
});
