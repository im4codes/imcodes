/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitRecord, type OrgUnitTreeSnapshot } from '@shared/org-units.js';

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(async () => ({ version: 1, updatedAt: 1, units: [], bindings: [] })),
  batchInitOrgUnitsApi: vi.fn(),
  createOrgUnitApi: vi.fn(),
  updateOrgUnitApi: vi.fn(),
  upsertOrgUnitBindingApi: vi.fn(),
}));

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: vi.fn(async () => []),
  runAgentSkills: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/api/agent-mcp.js', () => ({
  listAgentMcp: vi.fn(async () => ({ servers: [], agents: [] })),
}));

vi.mock('../src/api/org-dispatches.js', () => ({
  fetchOrgDispatches: vi.fn(async () => []),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  applyAdvisoryCouncilConfig: vi.fn(async () => ({ ok: true })),
  fetchAdvisoryCouncilConfig: vi.fn(async () => ({ serverId: 'srv-1', sessionName: 'deck_hq_brain', maxAdvisors: 5, config: { slots: [] } })),
  fetchAdvisoryCouncilTemplates: vi.fn(async () => ({ maxAdvisors: 5, templates: [] })),
  acknowledgeAdvisoryCouncilDriftAlert: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/hooks/useAgentAvailability.js', () => ({
  useAgentAvailability: () => ({
    availability: { 'claude-code-sdk': { installed: true, loggedIn: true } },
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
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

import { OpcHubModal } from '../src/components/opc/OpcHubModal.js';
import { SessionTree } from '../src/components/SessionTree.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { __resetOrgDispatchesStoreForTests } from '../src/stores/org-dispatches-store.js';
import { __resetOpcHubStoreForTests } from '../src/stores/opc-hub-store.js';
import { batchInitOrgUnitsApi } from '../src/org-units-api.js';
import { runAgentSkills } from '../src/api/agent-skills.js';

function makeUnit(id: string, parentId: string | null, name: string): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId === null ? ORG_UNIT_KINDS.GROUP : ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: 'srv-1',
    headSessionKey: 'deck_hq_brain',
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('OPC 2.0 real-browser regression fixes', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    __resetOrgDispatchesStoreForTests();
    __resetOpcHubStoreForTests();
  });

  afterEach(() => {
    cleanup();
    document.querySelectorAll('[data-testid="dummy-top-overlay"]').forEach((el) => el.remove());
  });

  it('closes only the topmost child quick modal on Escape and keeps OpcHubModal open', async () => {
    const units = [makeUnit('u_hq', null, 'HQ'), makeUnit('u_sales', 'u_hq', 'Sales')];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1, units, bindings: [] }, { accountUserId: 'u1' });

    const onClose = vi.fn();
    const { getByTestId, queryByTestId, getByText } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onOpenAdvancedManager={() => {}}
        onClose={onClose}
      />,
    );

    // Open Edit Department child modal and press Escape -> only child closes.
    fireEvent.click(getByTestId('opc-dept-card-u_sales').querySelector('button:nth-of-type(2)')!);
    expect(getByTestId('opc-edit-dept-modal')).toBeTruthy();
    expect(getByTestId('opc-edit-dept-modal').classList.contains('dialog-overlay')).toBe(true);

    // If another overlay is mounted above the child modal, Escape must NOT close child or parent.
    const topOverlay = document.createElement('div');
    topOverlay.className = 'dialog-overlay';
    topOverlay.setAttribute('data-testid', 'dummy-top-overlay');
    document.body.appendChild(topOverlay);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(getByTestId('opc-edit-dept-modal')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    topOverlay.remove();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => {
      expect(queryByTestId('opc-edit-dept-modal')).toBeNull();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Open Add, Equip, and Council modals and verify each carries dialog-overlay and handles Escape.
    fireEvent.click(getByText('opcHub.actions.addDepartment'));
    expect(getByTestId('opc-add-dept-modal').classList.contains('dialog-overlay')).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => expect(queryByTestId('opc-add-dept-modal')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(getByTestId('opc-dept-card-u_sales').querySelector('button:nth-of-type(4)')!);
    expect(getByTestId('opc-equip-skills-modal').classList.contains('dialog-overlay')).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => expect(queryByTestId('opc-equip-skills-modal')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(getByTestId('opc-dept-card-u_sales').querySelector('button:nth-of-type(3)')!);
    expect(getByTestId('opc-council-modal').classList.contains('dialog-overlay')).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => expect(queryByTestId('opc-council-modal')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();

    // With 0 child modals open, Escape closes OpcHubModal itself.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not show premature 0/0/0 packResult before skill installation completes in wizard Step 2', async () => {
    const emptySnapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1, units: [], bindings: [] };
    applyOrgUnitsSnapshot(emptySnapshot, { accountUserId: 'u1' });

    // Hold batchInit pending so Step 2 stays active with skillInstallState.done === false.
    let resolveInit!: (val: unknown) => void;
    vi.mocked(batchInitOrgUnitsApi).mockImplementationOnce(
      () => new Promise((resolve) => { resolveInit = resolve; }) as never,
    );
    vi.mocked(runAgentSkills).mockResolvedValue({ ok: true });

    const { getByTestId } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Main', online: true }]}
        ws={{ connected: true, onMessage: () => () => {}, sendSessionCommand: vi.fn(), requestSessionList: vi.fn() } as never}
        onSpawnMainSession={vi.fn(async () => 'deck_hq_brain')}
        onOpenAdvancedManager={() => {}}
        onClose={() => {}}
      />,
    );

    fireEvent.click(getByTestId('opc-wizard-launch-btn'));
    const statusText = getByTestId('opc-wizard-skill-status').textContent ?? '';
    expect(statusText).toContain('opcHub.skills.installing');
    expect(statusText).not.toContain('opcHub.skills.packResult');

    // Cleanly settle pending promise.
    resolveInit({
      createdByRefId: {},
      snapshot: emptySnapshot,
    });
  });

  it('stacks the empty-state SessionTree OPC button cleanly above a dedicated span label', () => {
    const { container, getByTestId } = render(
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

    const empty = container.querySelector('.session-tree-empty');
    expect(empty).toBeTruthy();
    const actions = empty!.querySelector('.session-tree-header-actions') as HTMLElement | null;
    expect(actions).toBeTruthy();
    expect(actions!.style.marginBottom).toBe('');
    expect(getByTestId('session-tree-opc-hub-btn')).toBeTruthy();
    expect(empty!.querySelector(':scope > span')?.textContent).toContain('sidebar.noSessions');
  });

  it('places OrgUnitsModalsHost outside the keyed .layout container in app.tsx', () => {
    const appSource = readFileSync(resolve(process.cwd(), 'src/app.tsx'), 'utf8');
    const providerStart = appSource.indexOf('<AskQuestionDismissContext.Provider value={askQuestionDismissal}>');
    const layoutStart = appSource.indexOf('key={aggregateViewActive && !selectedShareTarget', providerStart);
    const providerEnd = appSource.indexOf('</AskQuestionDismissContext.Provider>', providerStart);
    const hostIdx = appSource.indexOf('<OrgUnitsModalsHost', providerStart);

    expect(providerStart).toBeGreaterThan(-1);
    expect(layoutStart).toBeGreaterThan(providerStart);
    expect(hostIdx).toBeGreaterThan(layoutStart);
    expect(hostIdx).toBeLessThan(providerEnd);

    // Ensure the host sits after the keyed layout's closing </div>.
    const betweenHostAndProviderEnd = appSource.slice(hostIdx, providerEnd);
    expect(betweenHostAndProviderEnd).not.toContain('</div>');
  });
});
