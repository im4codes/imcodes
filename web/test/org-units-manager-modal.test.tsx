/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ORG_UNIT_KINDS, type OrgUnitRecord, type OrgUnitTreeSnapshot } from '@shared/org-units.js';

const mockCreate = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockBind = vi.fn();
const mockFetch = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: (...args: unknown[]) => mockFetch(...args),
  createOrgUnitApi: (...args: unknown[]) => mockCreate(...args),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdate(...args),
  deleteOrgUnitApi: (...args: unknown[]) => mockDelete(...args),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockBind(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { OrgUnitsManagerModal } from '../src/components/OrgUnitsManagerModal.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { ApiError } from '../src/api.js';
import zhCN from '../src/i18n/locales/zh-CN.json';

function makeUnit(id: string, parentId: string | null, kind: OrgUnitRecord['kind'], name: string, identityContent = ''): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent,
    identityHash: '',
    identityRevision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('OrgUnitsManagerModal', () => {
  beforeEach(() => {
    __resetOrgUnitsStoreForTests();
    mockCreate.mockReset();
    mockUpdate.mockReset();
    mockDelete.mockReset();
    mockBind.mockReset();
    mockFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders recursive tree, live inheritance preview, cycle/depth-safe parent picker, identity count/save/clear, bindings, and delete modes', async () => {
    const units: OrgUnitRecord[] = [
      makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Holding Group', 'Top rules'),
      makeUnit('s1', 'g1', ORG_UNIT_KINDS.SUBSIDIARY, 'Sub A', 'Sub rules'),
      makeUnit('d1', 's1', ORG_UNIT_KINDS.DEPARTMENT, 'Engineering', 'Eng rules'),
      makeUnit('l4', 'd1', ORG_UNIT_KINDS.DIVISION, 'Platform'),
      makeUnit('l5', 'l4', ORG_UNIT_KINDS.TEAM, 'Backend'),
      makeUnit('l6', 'l5', ORG_UNIT_KINDS.CUSTOM, 'Storage'),
    ];
    const snapshot: OrgUnitTreeSnapshot = {
      version: 1,
      updatedAt: 1000,
      units,
      bindings: [
        { userId: 'u1', targetType: 'project', targetKey: 'repo-alpha', unitId: 's1', updatedAt: 1000 },
      ],
    };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    mockUpdate.mockResolvedValue({
      unit: { ...units[1]!, identityContent: 'Updated 😀' },
      snapshot: { ...snapshot, version: 2 },
    });
    mockBind.mockResolvedValue({
      binding: { userId: 'u1', targetType: 'project', targetKey: 'repo-beta', unitId: 's1', updatedAt: 2000 },
      snapshot: {
        ...snapshot,
        version: 3,
        bindings: [
          ...snapshot.bindings,
          { userId: 'u1', targetType: 'project', targetKey: 'repo-beta', unitId: 's1', updatedAt: 2000 },
        ],
      },
    });
    mockDelete.mockResolvedValue({
      deletedIds: ['s1'],
      snapshot: { ...snapshot, version: 4, units: units.filter((u) => u.id !== 's1') },
    });

    const { getByTestId, getByText } = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        initialUnitId="s1"
        knownMainSessions={[{ serverId: 'srv_1', serverName: 'MainBox', sessionKey: 'deck_eng_brain', label: 'Eng Lead' }]}
        knownProjects={[{ key: 'repo-beta', label: 'repo-beta' }]}
        onClose={() => {}}
      />,
    );

    // Live inheritance preview includes User -> Holding Group -> Sub A.
    const preview = getByTestId('org-inheritance-preview');
    expect(preview.textContent).toContain('Holding Group');
    expect(preview.textContent).toContain('Sub A');

    // Reparent select must exclude self (s1) and descendants (d1..l6).
    const parentSelect = getByTestId('org-unit-parent-select') as HTMLSelectElement;
    const optionValues = [...parentSelect.options].map((o) => o.value);
    expect(optionValues).toContain('g1');
    expect(optionValues).not.toContain('s1');
    expect(optionValues).not.toContain('d1');
    expect(optionValues).not.toContain('l6');

    // Unicode code-point count & save identity + head session.
    const identityInput = getByTestId('org-unit-identity-input') as HTMLTextAreaElement;
    fireEvent.input(identityInput, { target: { value: 'Updated 😀' } });
    expect(getByTestId('org-identity-count').textContent).toContain('"count":9');
    const headSelect = getByTestId('org-unit-head-select') as HTMLSelectElement;
    headSelect.value = 'srv_1\0deck_eng_brain';
    headSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(headSelect.value).toBe('srv_1\0deck_eng_brain');
    });
    fireEvent.click(getByTestId('org-save-unit-btn'));

    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('s1', expect.objectContaining({
        headServerId: 'srv_1',
        headSessionKey: 'deck_eng_brain',
        identityContent: 'Updated 😀',
      }));
    });

    // Clear identity.
    fireEvent.click(getByTestId('org-clear-identity-btn'));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('s1', { identityContent: '' });
    });

    // Bind project.
    const bindKeySelect = getByTestId('org-binding-key-select') as HTMLSelectElement;
    bindKeySelect.value = 'repo-beta';
    bindKeySelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect((getByTestId('org-add-binding-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(getByTestId('org-add-binding-btn'));
    await waitFor(() => {
      expect(mockBind).toHaveBeenCalledWith({ targetType: 'project', targetKey: 'repo-beta', unitId: 's1' });
    });

    // Delete with cascade mode.
    fireEvent.click(getByTestId('org-open-delete-btn'));
    fireEvent.click(getByText('orgUnits.manager.deleteModeCascade'));
    fireEvent.click(getByTestId('org-confirm-delete-btn'));
    await waitFor(() => {
      expect(mockDelete).toHaveBeenCalledWith('s1', 'cascade');
    });
  });

  it('creates a new root unit via the form', async () => {
    const emptySnapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units: [], bindings: [] };
    applyOrgUnitsSnapshot(emptySnapshot, { accountUserId: 'u1' });
    mockCreate.mockResolvedValueOnce({
      unit: makeUnit('g_new', null, ORG_UNIT_KINDS.GROUP, 'New Group'),
      snapshot: { ...emptySnapshot, version: 2, units: [makeUnit('g_new', null, ORG_UNIT_KINDS.GROUP, 'New Group')] },
    });

    const { getByTestId } = render(
      <OrgUnitsManagerModal accountUserId="u1" onClose={() => {}} />,
    );

    fireEvent.click(getByTestId('org-add-root-btn'));
    fireEvent.input(getByTestId('org-unit-name-input'), { target: { value: 'New Group' } });
    fireEvent.click(getByTestId('org-save-unit-btn'));

    await waitFor(() => {
      expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
        parentId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        name: 'New Group',
      }));
    });
  });

  it('portals above SessionSettingsDialog, handles Escape on topmost layer only, and translates API errors', async () => {
    const emptySnapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units: [], bindings: [] };
    applyOrgUnitsSnapshot(emptySnapshot, { accountUserId: 'u1' });
    mockCreate.mockRejectedValueOnce(new ApiError(400, JSON.stringify({ error: 'org_unit_max_depth' })));

    const settingsOverlay = document.createElement('div');
    settingsOverlay.className = 'dialog-overlay session-settings-overlay has-child-dialog';
    document.body.appendChild(settingsOverlay);

    const onClose = vi.fn();
    const { getByTestId } = render(
      <OrgUnitsManagerModal accountUserId="u1" onClose={onClose} />,
    );

    try {
      const modal = getByTestId('org-units-manager-modal');
      // Portaled directly under document.body, after settingsOverlay, with child overlay class.
      expect(modal.parentElement).toBe(document.body);
      expect(modal.className).toContain('dialog-overlay');
      expect(modal.className).toContain('session-settings-child-overlay');
      const overlays = document.querySelectorAll('.dialog-overlay');
      expect(overlays[overlays.length - 1]).toBe(modal);

      // Submit fails with ApiError(400, org_unit_max_depth) -> localized error key, never raw "API 400:".
      fireEvent.click(getByTestId('org-add-root-btn'));
      fireEvent.input(getByTestId('org-unit-name-input'), { target: { value: 'Too Deep' } });
      fireEvent.click(getByTestId('org-save-unit-btn'));

      await waitFor(() => {
        const alertText = modal.querySelector('[role="alert"]')?.textContent ?? '';
        expect(alertText).toContain('orgUnits.errors.org_unit_max_depth');
        expect(alertText).not.toContain('API 400');
      });
      // Confirm zh-CN locale actually defines a localized Chinese message for it.
      expect(zhCN.orgUnits.errors.org_unit_max_depth).toContain('层级');

      // Escape closes the topmost modal.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      settingsOverlay.remove();
    }
  });
});
