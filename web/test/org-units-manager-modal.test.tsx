/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/preact';
import { ORG_UNIT_BINDING_TARGET_TYPES, ORG_UNIT_KINDS, type OrgUnitRecord, type OrgUnitTreeSnapshot } from '@shared/org-units.js';

const mockCreate = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockBind = vi.fn();
const mockFetch = vi.fn();
const mockFetchChannelSessionOptions = vi.fn();
const mockListQuickCollabCandidates = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: (...args: unknown[]) => mockFetch(...args),
  createOrgUnitApi: (...args: unknown[]) => mockCreate(...args),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdate(...args),
  deleteOrgUnitApi: (...args: unknown[]) => mockDelete(...args),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockBind(...args),
}));

vi.mock('../src/api/channels.js', () => ({
  fetchChannelSessionOptions: (...args: unknown[]) => mockFetchChannelSessionOptions(...args),
}));

vi.mock('../src/api/quick-collab.js', () => ({
  listQuickCollabCandidates: (...args: unknown[]) => mockListQuickCollabCandidates(...args),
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

function makeUnit(
  id: string,
  parentId: string | null,
  kind: OrgUnitRecord['kind'],
  name: string,
  identityContent = '',
  headServerId: string | null = null,
  headSessionKey: string | null = null,
): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind,
    name,
    icon: null,
    sortOrder: 0,
    headServerId,
    headSessionKey,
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
    mockFetchChannelSessionOptions.mockReset();
    mockListQuickCollabCandidates.mockReset();
    mockFetchChannelSessionOptions.mockResolvedValue({ servers: [], sessions: [] });
    mockListQuickCollabCandidates.mockResolvedValue({ currentSubs: [], sameServer: [], remoteServers: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders recursive tree, live inheritance preview, cycle/depth-safe parent picker, unified head picker (select + clear), identity count/save/clear, bindings, and delete modes', async () => {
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

    const { getByTestId, getByText, queryByTestId } = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="srv_1"
        activeSessionKey="deck_chair_brain"
        serverNamesById={{ srv_1: 'MainBox', srv_2: 'RemoteBox' }}
        initialUnitId="s1"
        knownMainSessions={[
          { serverId: 'srv_1', serverName: 'MainBox', sessionKey: 'deck_chair_brain', label: 'Chairman', online: true },
          { serverId: 'srv_1', serverName: 'MainBox', sessionKey: 'deck_eng_brain', label: 'Eng Lead', online: true },
        ]}
        knownProjects={[{ key: 'repo-beta', label: 'repo-beta' }]}
        onClose={() => {}}
      />,
    );

    // No native head <select> remains.
    expect(queryByTestId('org-unit-head-select')).toBeNull();
    expect(getByTestId('org-unit-head-picker-trigger')).toBeTruthy();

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

    // Unicode code-point count & pick head session via AgentSessionPickerModal.
    const identityInput = getByTestId('org-unit-identity-input') as HTMLTextAreaElement;
    fireEvent.input(identityInput, { target: { value: 'Updated 😀' } });
    expect(getByTestId('org-identity-count').textContent).toContain('"count":9');

    fireEvent.click(getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(getByTestId('org-unit-head-picker-modal')).toBeTruthy();
      expect(getByTestId('org-unit-head-picker-option-srv_1-deck_eng_brain')).toBeTruthy();
    });
    // Active/self session MUST remain selectable even when /candidates omits it.
    expect(getByTestId('org-unit-head-picker-option-srv_1-deck_chair_brain')).toBeTruthy();

    fireEvent.click(getByTestId('org-unit-head-picker-option-srv_1-deck_eng_brain'));
    await waitFor(() => {
      expect(queryByTestId('org-unit-head-picker-modal')).toBeNull();
      expect(getByTestId('org-unit-head-picker-trigger').textContent).toContain('Eng Lead');
    });
    fireEvent.click(getByTestId('org-save-unit-btn'));

    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('s1', expect.objectContaining({
        headServerId: 'srv_1',
        headSessionKey: 'deck_eng_brain',
        identityContent: 'Updated 😀',
      }));
    });

    // Clear head session via trigger clear button and save -> sends null/null.
    fireEvent.click(getByTestId('org-unit-head-picker-clear'));
    fireEvent.click(getByTestId('org-save-unit-btn'));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('s1', expect.objectContaining({
        headServerId: null,
        headSessionKey: null,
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

  it('uses AgentSessionPicker for session bindings across servers, never falls back to raw input when empty, and formats readable binding labels', async () => {
    const units: OrgUnitRecord[] = [
      makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Holding Group', '', 'old_srv', 'deck_legacy_brain'),
      makeUnit('d1', 'g1', ORG_UNIT_KINDS.DEPARTMENT, 'Ops', '', 'srv_2', 'deck_ops_brain'),
    ];
    const snapshot: OrgUnitTreeSnapshot = {
      version: 1,
      updatedAt: 1000,
      units,
      bindings: [
        { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv_2:deck_ops_brain', unitId: 'g1', updatedAt: 1000 },
      ],
    };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    mockFetchChannelSessionOptions.mockResolvedValue({
      servers: [
        { id: 'srv_1', name: 'MainBox', online: true },
        { id: 'srv_2', name: 'RemoteBox', online: true },
      ],
      sessions: [
        { serverId: 'srv_1', serverName: 'MainBox', sessionName: 'deck_chair_brain', sessionLabel: 'Chairman', projectName: 'chair', online: true },
        { serverId: 'srv_2', serverName: 'RemoteBox', sessionName: 'deck_ops_brain', sessionLabel: 'Ops Lead', projectName: 'ops', online: true },
        { serverId: 'srv_2', serverName: 'RemoteBox', sessionName: 'deck_sub_worker1', sessionLabel: 'Ops Helper', projectName: null, online: true },
      ],
    });
    mockBind.mockResolvedValueOnce({
      binding: { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: 'srv_2:deck_ops_brain', unitId: 'g1', updatedAt: 2000 },
      snapshot: { ...snapshot, version: 2 },
    });
    mockUpdate.mockResolvedValueOnce({
      unit: { ...units[0]!, name: 'Holding Group Renamed' },
      snapshot: { ...snapshot, version: 3 },
    });

    const { getByTestId, queryByTestId, getByText } = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="srv_1"
        activeSessionKey="deck_chair_brain"
        initialUnitId="g1"
        knownMainSessions={[]}
        onClose={() => {}}
      />,
    );

    // Unlisted legacy head session stays displayed cleanly and is preserved on unrelated rename.
    expect(getByTestId('org-unit-head-picker-trigger').textContent).toContain('legacy · old_srv');
    fireEvent.input(getByTestId('org-unit-name-input'), { target: { value: 'Holding Group Renamed' } });
    fireEvent.click(getByTestId('org-save-unit-btn'));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('g1', expect.objectContaining({
        name: 'Holding Group Renamed',
        headServerId: 'old_srv',
        headSessionKey: 'deck_legacy_brain',
      }));
    });

    // Existing session binding displays readable label (once remote sessions hydrate) with raw key in title.
    await waitFor(() => {
      const bindingKeyEl = document.querySelector('.org-binding-key');
      expect(bindingKeyEl?.getAttribute('title')).toBe('srv_2:deck_ops_brain');
      expect(bindingKeyEl?.textContent).toContain('Ops Lead');
    });

    // Switch bindType to SESSION -> ALWAYS renders trigger (never raw text input even with knownMainSessions=[]).
    const typeSelect = getByTestId('org-binding-type-select') as HTMLSelectElement;
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.SESSION;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(queryByTestId('org-binding-key-input')).toBeNull();
      expect(queryByTestId('org-binding-key-select')).toBeNull();
      expect(getByTestId('org-binding-session-picker-trigger')).toBeTruthy();
    });

    // Open binding picker -> switch to remoteServers tab -> opt-in sub-sessions -> pick cross-server main session.
    fireEvent.click(getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-modal')).toBeTruthy();
      expect(getByTestId('org-binding-session-picker-tab-remoteServers')).toBeTruthy();
    });
    fireEvent.click(getByTestId('org-binding-session-picker-tab-remoteServers'));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-option-srv_2-deck_ops_brain')).toBeTruthy();
    });
    // Opt-in sub-session toggle reveals expandable remote sub-session group.
    const showSubsToggle = getByTestId('org-binding-session-picker-show-subs-toggle') as HTMLInputElement;
    showSubsToggle.checked = true;
    showSubsToggle.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-orphan-toggle-srv_2')).toBeTruthy();
    });
    fireEvent.click(getByTestId('org-binding-session-picker-orphan-toggle-srv_2'));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-option-srv_2-deck_sub_worker1')).toBeTruthy();
    });
    fireEvent.click(getByTestId('org-binding-session-picker-option-srv_2-deck_ops_brain'));
    await waitFor(() => {
      expect(queryByTestId('org-binding-session-picker-modal')).toBeNull();
      expect(getByTestId('org-binding-session-picker-trigger').textContent).toContain('Ops Lead');
    });

    fireEvent.click(getByTestId('org-add-binding-btn'));
    await waitFor(() => {
      expect(mockBind).toHaveBeenCalledWith({
        targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
        targetKey: 'srv_2:deck_ops_brain',
        unitId: 'g1',
      });
    });

    // Switching selected unit resets head trigger to the new unit's head session.
    fireEvent.click(getByText('Ops'));
    await waitFor(() => {
      expect(getByTestId('org-unit-head-picker-trigger').textContent).toContain('Ops Lead');
    });
  });

  it('guards nested Escape so picker closes first and keeps OrgUnitsManagerModal open, and skips fetchChannelSessionOptions on relayOrigin', async () => {
    const units: OrgUnitRecord[] = [
      makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Relay Group'),
    ];
    const snapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units, bindings: [] };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1', relayOrigin: 'https://relay.example.com' });

    const onClose = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        relayOrigin="https://relay.example.com"
        activeServerId="srv_r"
        initialUnitId="g1"
        knownMainSessions={[{ serverId: 'srv_r', serverName: 'RelayBox', sessionKey: 'deck_r_brain', label: 'Relay Lead', online: true }]}
        onClose={onClose}
      />,
    );

    // Must not call local /api/server fetchChannelSessionOptions when relayOrigin is set.
    expect(mockFetchChannelSessionOptions).not.toHaveBeenCalled();

    // Open head picker.
    fireEvent.click(getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(getByTestId('org-unit-head-picker-modal')).toBeTruthy();
    });

    // First Escape dispatched on window must NOT close OrgUnitsManagerModal while picker is open.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();

    // Escape dispatched on document closes ONLY the picker modal via capture listener.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => {
      expect(queryByTestId('org-unit-head-picker-modal')).toBeNull();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Switching bindType between project and session clears stale selection cleanly.
    const typeSelect = getByTestId('org-binding-type-select') as HTMLSelectElement;
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.SESSION;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-trigger')).toBeTruthy();
    });
    fireEvent.click(getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-option-srv_r-deck_r_brain')).toBeTruthy();
    });
    fireEvent.click(getByTestId('org-binding-session-picker-option-srv_r-deck_r_brain'));
    await waitFor(() => {
      expect((getByTestId('org-add-binding-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.PROJECT;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect((getByTestId('org-add-binding-btn') as HTMLButtonElement).disabled).toBe(true);
    });

    // Second Escape (no picker open) closes OrgUnitsManagerModal.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps session binding picker trigger rendered when both local and remote sessions are empty', async () => {
    const units: OrgUnitRecord[] = [makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Empty Group')];
    const snapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units, bindings: [] };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    const { getByTestId, queryByTestId } = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        initialUnitId="g1"
        knownMainSessions={[]}
        onClose={() => {}}
      />,
    );

    const typeSelect = getByTestId('org-binding-type-select') as HTMLSelectElement;
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.SESSION;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(queryByTestId('org-binding-key-input')).toBeNull();
      expect(getByTestId('org-binding-session-picker-trigger')).toBeTruthy();
    });

    fireEvent.click(getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(getByTestId('org-binding-session-picker-modal')).toBeTruthy();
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
      expect(modal.parentElement).toBe(document.body);
      expect(modal.className).toContain('dialog-overlay');
      expect(modal.className).toContain('session-settings-child-overlay');
      const overlays = document.querySelectorAll('.dialog-overlay');
      expect(overlays[overlays.length - 1]).toBe(modal);

      fireEvent.click(getByTestId('org-add-root-btn'));
      fireEvent.input(getByTestId('org-unit-name-input'), { target: { value: 'Too Deep' } });
      fireEvent.click(getByTestId('org-save-unit-btn'));

      await waitFor(() => {
        const alertText = modal.querySelector('[role="alert"]')?.textContent ?? '';
        expect(alertText).toContain('orgUnits.errors.org_unit_max_depth');
        expect(alertText).not.toContain('API 400');
      });
      expect(zhCN.orgUnits.errors.org_unit_max_depth).toContain('层级');

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      settingsOverlay.remove();
    }
  });

  it('keeps explicit active session selectable in both pickers when local list is empty and remote fetch omits that server, and omits fake self when activeSessionKey is absent', async () => {
    const units: OrgUnitRecord[] = [makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Holding Group')];
    const snapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units, bindings: [] };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    mockFetchChannelSessionOptions.mockResolvedValue({
      servers: [{ id: 's2', name: 'RemoteTwo', online: true }],
      sessions: [
        { serverId: 's2', serverName: 'RemoteTwo', sessionName: 'deck_r2_brain', sessionLabel: 'Remote Two', projectName: 'r2', online: true },
      ],
    });
    // Quick-Collab candidates omit the active host session itself as usual.
    mockListQuickCollabCandidates.mockResolvedValue({
      currentSubs: [],
      sameServer: [],
      remoteServers: [
        {
          serverId: 's2',
          serverName: 'RemoteTwo',
          online: true,
          sessions: [
            { serverId: 's2', serverName: 'RemoteTwo', sessionKey: 'deck_r2_brain', sessionId: null, kind: 'main', defaultName: 'RemoteTwo:Remote Two', online: true, alreadyAdded: false, projectName: 'r2', sessionLabel: 'Remote Two', subLabel: null, parentSession: null, state: 'idle', agentType: 'codex-sdk' },
          ],
        },
      ],
    });

    const view = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="s1"
        activeSessionKey="deck_chair_brain"
        serverNamesById={{ s1: 'LocalOne', s2: 'RemoteTwo' }}
        initialUnitId="g1"
        knownMainSessions={[]}
        onClose={() => {}}
      />,
    );

    // Wait for remote tab to populate, then verify active self session exists in sameServer tab for HEAD picker.
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-tab-remoteServers').textContent).toContain('(1)');
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-tab-sameServer'));
    await waitFor(() => {
      const selfOpt = view.getByTestId('org-unit-head-picker-option-s1-deck_chair_brain');
      expect(selfOpt).toBeTruthy();
      expect(selfOpt.querySelector('.quick-collab-dot')?.className).toContain('is-unknown');
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-close'));

    // Same invariant holds for SESSION binding picker.
    const typeSelect = view.getByTestId('org-binding-type-select') as HTMLSelectElement;
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.SESSION;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-trigger')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-tab-remoteServers').textContent).toContain('(1)');
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-tab-sameServer'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-option-s1-deck_chair_brain')).toBeTruthy();
    });
    view.unmount();

    // Without activeSessionKey, sameServer tab stays empty (never fabricates a self session from knownMainSessions or remote).
    const noActiveView = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="s1"
        activeSessionKey={null}
        initialUnitId="g1"
        knownMainSessions={[]}
        onClose={() => {}}
      />,
    );
    fireEvent.click(noActiveView.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(noActiveView.getByTestId('org-unit-head-picker-tab-remoteServers').textContent).toContain('(1)');
    });
    expect(noActiveView.getByTestId('org-unit-head-picker-tab-sameServer').textContent).toContain('(0)');
    expect(noActiveView.queryByTestId('org-unit-head-picker-option-s1-deck_chair_brain')).toBeNull();
  });

  it('tracks live online/offline transitions over stale remote snapshots in both picker candidates and selected triggers', async () => {
    const units: OrgUnitRecord[] = [makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Live Group')];
    const snapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units, bindings: [] };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    mockFetchChannelSessionOptions.mockResolvedValue({
      servers: [{ id: 's1', name: 'LocalOne', online: true }],
      sessions: [
        { serverId: 's1', serverName: 'LocalOne', sessionName: 'deck_chair_brain', sessionLabel: 'Chairman', projectName: 'chair', online: true },
      ],
    });
    mockListQuickCollabCandidates.mockResolvedValue({ currentSubs: [], sameServer: [], remoteServers: [] });

    const renderWithOnline = (online: boolean) => (
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="s1"
        activeSessionKey="deck_chair_brain"
        serverNamesById={{ s1: 'LocalOne' }}
        initialUnitId="g1"
        knownMainSessions={[
          { serverId: 's1', serverName: 'LocalOne', sessionKey: 'deck_chair_brain', label: 'Chairman', project: 'chair', online },
        ]}
        onClose={() => {}}
      />
    );

    const view = render(renderWithOnline(true));

    // Wait for remote snapshot to load (online=true), then select Chairman as head & binding.
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(mockFetchChannelSessionOptions).toHaveBeenCalledTimes(1);
      expect(view.getByTestId('org-unit-head-picker-option-s1-deck_chair_brain').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-option-s1-deck_chair_brain'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });

    const typeSelect = view.getByTestId('org-binding-type-select') as HTMLSelectElement;
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.SESSION;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-trigger')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-option-s1-deck_chair_brain')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-option-s1-deck_chair_brain'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });

    // Live transition: online -> offline MUST win over stale remoteSessions snapshot AND stale picked option cache.
    view.rerender(renderWithOnline(false));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
      expect(view.getByTestId('org-binding-session-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-option-s1-deck_chair_brain').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
    });

    // Reverse transition: offline -> online MUST immediately flip both candidate and triggers back online.
    view.rerender(renderWithOnline(true));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-option-s1-deck_chair_brain').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
      expect(view.getByTestId('org-unit-head-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
      expect(view.getByTestId('org-binding-session-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });
  });

  it('supports cross-server search + save head session and clearing head session from inside the picker modal', async () => {
    const units: OrgUnitRecord[] = [
      makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Global Group'),
    ];
    const snapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units, bindings: [] };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    mockFetchChannelSessionOptions.mockResolvedValue({
      servers: [
        { id: 'srv_1', name: 'MainBox', online: true },
        { id: 'srv_2', name: 'TokyoBox', online: true },
      ],
      sessions: [
        { serverId: 'srv_1', serverName: 'MainBox', sessionName: 'deck_chair_brain', sessionLabel: 'Chairman', projectName: 'chair', online: true },
        { serverId: 'srv_2', serverName: 'TokyoBox', sessionName: 'deck_jp_brain', sessionLabel: 'Tokyo Lead', projectName: 'jp', online: true },
        { serverId: 'srv_2', serverName: 'TokyoBox', sessionName: 'deck_other_brain', sessionLabel: 'Other', projectName: 'other', online: true },
      ],
    });
    mockUpdate
      .mockResolvedValueOnce({
        unit: { ...units[0]!, headServerId: 'srv_2', headSessionKey: 'deck_jp_brain' },
        snapshot: {
          ...snapshot,
          version: 2,
          units: [{ ...units[0]!, headServerId: 'srv_2', headSessionKey: 'deck_jp_brain' }],
        },
      })
      .mockResolvedValueOnce({
        unit: { ...units[0]!, headServerId: null, headSessionKey: null },
        snapshot: { ...snapshot, version: 3, units },
      });

    const view = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="srv_1"
        activeSessionKey="deck_chair_brain"
        serverNamesById={{ srv_1: 'MainBox', srv_2: 'TokyoBox' }}
        initialUnitId="g1"
        knownMainSessions={[
          { serverId: 'srv_1', serverName: 'MainBox', sessionKey: 'deck_chair_brain', label: 'Chairman', project: 'chair', online: true },
        ]}
        onClose={() => {}}
      />,
    );

    // Search cross-server session and save as Head Session.
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-tab-remoteServers')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-tab-remoteServers'));
    const searchInput = view.getByTestId('org-unit-head-picker-search-input') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: 'Tokyo Lead' } });
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-option-srv_2-deck_jp_brain')).toBeTruthy();
      expect(view.queryByTestId('org-unit-head-picker-option-srv_2-deck_other_brain')).toBeNull();
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-option-srv_2-deck_jp_brain'));
    fireEvent.click(view.getByTestId('org-save-unit-btn'));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('g1', expect.objectContaining({
        headServerId: 'srv_2',
        headSessionKey: 'deck_jp_brain',
      }));
    });

    // Clear Head Session from INSIDE the picker modal header and save null/null.
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    const pickerModal = await waitFor(() => view.getByTestId('org-unit-head-picker-modal'));
    fireEvent.click(within(pickerModal).getByTestId('org-unit-head-picker-clear'));
    await waitFor(() => {
      expect(view.queryByTestId('org-unit-head-picker-modal')).toBeNull();
    });
    fireEvent.click(view.getByTestId('org-save-unit-btn'));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith('g1', expect.objectContaining({
        headServerId: null,
        headSessionKey: null,
      }));
    });
  });

  it('preserves authoritative remote candidate online/offline status over stale channel snapshot on both head and binding triggers', async () => {
    const units: OrgUnitRecord[] = [makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Remote Group')];
    const snapshot: OrgUnitTreeSnapshot = { version: 1, updatedAt: 1000, units, bindings: [] };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });

    // Stale channel snapshot reports s2/deck_r_off as ONLINE and s2/deck_r_on as OFFLINE.
    mockFetchChannelSessionOptions.mockResolvedValue({
      servers: [
        { id: 's1', name: 'LocalOne', online: true },
        { id: 's2', name: 'RemoteTwo', online: true },
      ],
      sessions: [
        { serverId: 's2', serverName: 'RemoteTwo', sessionName: 'deck_r_off', sessionLabel: 'Remote Off', projectName: 'off', online: true },
        { serverId: 's2', serverName: 'RemoteTwo', sessionName: 'deck_r_on', sessionLabel: 'Remote On', projectName: 'on', online: false },
      ],
    });
    // Authoritative Quick-Collab candidates report the OPPOSITE statuses.
    mockListQuickCollabCandidates.mockResolvedValue({
      currentSubs: [],
      sameServer: [],
      remoteServers: [
        {
          serverId: 's2',
          serverName: 'RemoteTwo',
          online: true,
          sessions: [
            { serverId: 's2', serverName: 'RemoteTwo', sessionKey: 'deck_r_off', sessionId: null, kind: 'main', defaultName: 'RemoteTwo:Remote Off', online: false, alreadyAdded: false, projectName: 'off', sessionLabel: 'Remote Off', subLabel: null, parentSession: null, state: 'stopped', agentType: 'codex-sdk' },
            { serverId: 's2', serverName: 'RemoteTwo', sessionKey: 'deck_r_on', sessionId: null, kind: 'main', defaultName: 'RemoteTwo:Remote On', online: true, alreadyAdded: false, projectName: 'on', sessionLabel: 'Remote On', subLabel: null, parentSession: null, state: 'idle', agentType: 'codex-sdk' },
          ],
        },
      ],
    });

    const view = render(
      <OrgUnitsManagerModal
        accountUserId="u1"
        activeServerId="s1"
        activeSessionKey="deck_chair_brain"
        serverNamesById={{ s1: 'LocalOne', s2: 'RemoteTwo' }}
        initialUnitId="g1"
        knownMainSessions={[
          { serverId: 's1', serverName: 'LocalOne', sessionKey: 'deck_chair_brain', label: 'Chairman', project: 'chair', online: true },
        ]}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(mockFetchChannelSessionOptions).toHaveBeenCalledTimes(1);
    });

    // Switch binding type to SESSION.
    const typeSelect = view.getByTestId('org-binding-type-select') as HTMLSelectElement;
    typeSelect.value = ORG_UNIT_BINDING_TARGET_TYPES.SESSION;
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-trigger')).toBeTruthy();
    });

    // 1. snapshot=online, candidate=offline -> BOTH head & binding triggers stay offline after selection.
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-tab-remoteServers')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-tab-remoteServers'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-option-s2-deck_r_off').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-option-s2-deck_r_off'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
    });

    fireEvent.click(view.getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-tab-remoteServers')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-tab-remoteServers'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-option-s2-deck_r_off').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-option-s2-deck_r_off'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.offline');
    });

    // 2. snapshot=offline, candidate=online -> BOTH head & binding triggers stay online after selection.
    fireEvent.click(view.getByTestId('org-unit-head-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-tab-remoteServers')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-tab-remoteServers'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-option-s2-deck_r_on').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });
    fireEvent.click(view.getByTestId('org-unit-head-picker-option-s2-deck_r_on'));
    await waitFor(() => {
      expect(view.getByTestId('org-unit-head-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });

    fireEvent.click(view.getByTestId('org-binding-session-picker-trigger'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-tab-remoteServers')).toBeTruthy();
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-tab-remoteServers'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-option-s2-deck_r_on').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });
    fireEvent.click(view.getByTestId('org-binding-session-picker-option-s2-deck_r_on'));
    await waitFor(() => {
      expect(view.getByTestId('org-binding-session-picker-trigger').querySelector('.quick-collab-dot')?.getAttribute('title')).toBe('quick_collab.online');
    });
  });
});
