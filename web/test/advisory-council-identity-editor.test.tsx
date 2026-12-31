/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  updateAdvisoryCouncilIdentities: vi.fn(),
  fetchAdvisoryCouncilConfig: vi.fn(),
  applyAdvisoryCouncilConfig: vi.fn(),
  removeAdvisoryCouncilSlot: vi.fn(),
  fetchAdoptableSubSessions: vi.fn(),
  adoptAdvisoryCouncilSubSession: vi.fn(),
  detachAdvisoryCouncilSlot: vi.fn(),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  updateAdvisoryCouncilIdentities: apiMocks.updateAdvisoryCouncilIdentities,
  fetchAdvisoryCouncilConfig: apiMocks.fetchAdvisoryCouncilConfig,
  applyAdvisoryCouncilConfig: apiMocks.applyAdvisoryCouncilConfig,
  removeAdvisoryCouncilSlot: apiMocks.removeAdvisoryCouncilSlot,
  fetchAdoptableSubSessions: apiMocks.fetchAdoptableSubSessions,
  adoptAdvisoryCouncilSubSession: apiMocks.adoptAdvisoryCouncilSubSession,
  detachAdvisoryCouncilSlot: apiMocks.detachAdvisoryCouncilSlot,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) => {
      if (typeof opts === 'string') return opts;
      return key;
    },
  }),
}));

import {
  AdvisoryCouncilIdentityEditor,
  pruneSlotIdentitiesForSlots,
  resolveSlotServerValue,
} from '../src/components/AdvisoryCouncilIdentityEditor.js';
import { AdvisoryCouncilSettingsSection } from '../src/components/AdvisoryCouncilSettingsSection.js';
import { QuickCollabCouncilTab } from '../src/components/QuickCollabCouncilTab.js';
import { __resetAdvisoryCouncilStoreForTests } from '../src/stores/advisory-council-store.js';
import type { AdvisoryCouncilConfig } from '@shared/advisory-council.js';

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

describe('AdvisoryCouncilIdentityEditor & 7-locale parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetAdvisoryCouncilStoreForTests();
  });

  afterEach(() => {
    cleanup();
  });

  it('preserves dirty shared and individual drafts across parent re-renders and saves independently', async () => {
    const baseConfig: AdvisoryCouncilConfig = {
      templateId: 'general_3',
      sharedIdentity: 'Initial shared',
      slots: [
        { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Architect', roleGuidance: 'Focus arch', sessionName: 'deck_sub_1' },
        { slotId: 'slot_2', roleKey: 'risk', roleLabel: 'Risk', roleGuidance: 'Focus risk', sessionName: 'deck_sub_2' },
      ],
      updatedAt: 1000,
    };
    const onConfigUpdated = vi.fn();

    const { getByTestId, rerender } = render(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: baseConfig,
      onConfigUpdated,
      testIdPrefix: 'id-ed',
    }));

    fireEvent.click(getByTestId('id-ed-shared-toggle'));
    fireEvent.input(getByTestId('id-ed-shared-textarea'), { target: { value: 'Draft shared rule' } });

    fireEvent.click(getByTestId('id-ed-slot-toggle-slot_1'));
    fireEvent.input(getByTestId('id-ed-slot-textarea-slot_1'), { target: { value: 'Draft arch guidance' } });

    rerender(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: { ...baseConfig, updatedAt: 2000, slots: [...baseConfig.slots] },
      onConfigUpdated,
      testIdPrefix: 'id-ed',
    }));
    expect((getByTestId('id-ed-shared-textarea') as HTMLTextAreaElement).value).toBe('Draft shared rule');
    expect((getByTestId('id-ed-slot-textarea-slot_1') as HTMLTextAreaElement).value).toBe('Draft arch guidance');

    apiMocks.updateAdvisoryCouncilIdentities.mockResolvedValueOnce({
      ok: true,
      config: { ...baseConfig, sharedIdentity: 'Draft shared rule', updatedAt: 3000 },
    });
    fireEvent.click(getByTestId('id-ed-shared-save'));
    await waitFor(() => {
      expect(apiMocks.updateAdvisoryCouncilIdentities).toHaveBeenCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', sharedIdentity: 'Draft shared rule' },
        null,
      );
    });
    expect(onConfigUpdated).toHaveBeenCalledTimes(1);

    apiMocks.updateAdvisoryCouncilIdentities.mockResolvedValueOnce({
      ok: true,
      config: {
        ...baseConfig,
        sharedIdentity: 'Draft shared rule',
        slots: [
          { ...baseConfig.slots[0]!, roleGuidance: 'Draft arch guidance' },
          baseConfig.slots[1]!,
        ],
        updatedAt: 4000,
      },
    });
    fireEvent.click(getByTestId('id-ed-slot-save-slot_1'));
    await waitFor(() => {
      expect(apiMocks.updateAdvisoryCouncilIdentities).toHaveBeenLastCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', slotId: 'slot_1', roleGuidance: 'Draft arch guidance' },
        null,
      );
    });
  });

  it('isolates drafts per session binding and ignores late replies after slot rebind (P0 #8)', async () => {
    let resolveLate!: (v: unknown) => void;
    apiMocks.updateAdvisoryCouncilIdentities.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLate = resolve; }),
    );
    const onConfigUpdated = vi.fn();
    const configA: AdvisoryCouncilConfig = {
      templateId: null,
      slots: [{ slotId: 'slot_1', roleKey: 'r', roleLabel: 'Advisor A', roleGuidance: 'Old A', sessionName: 'deck_sub_a' }],
      updatedAt: 1000,
    };

    const { getByTestId, rerender } = render(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: configA,
      onConfigUpdated,
      testIdPrefix: 'id-ed',
    }));

    fireEvent.click(getByTestId('id-ed-slot-toggle-slot_1'));
    fireEvent.input(getByTestId('id-ed-slot-textarea-slot_1'), { target: { value: 'Draft for A' } });
    fireEvent.click(getByTestId('id-ed-slot-save-slot_1'));

    // Rebind slot_1 to deck_sub_b while save for deck_sub_a is still in flight.
    const configB: AdvisoryCouncilConfig = {
      templateId: null,
      slots: [{ slotId: 'slot_1', roleKey: 'r', roleLabel: 'Advisor B', roleGuidance: 'Init B', sessionName: 'deck_sub_b' }],
      updatedAt: 2000,
    };
    rerender(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: configB,
      onConfigUpdated,
      testIdPrefix: 'id-ed',
    }));

    // Old late response resolves -> must be discarded!
    resolveLate({
      ok: true,
      config: { ...configA, slots: [{ ...configA.slots[0]!, roleGuidance: 'Draft for A' }], updatedAt: 3000 },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(onConfigUpdated).not.toHaveBeenCalled();

    // Opening slot_1 now shows Advisor B's value, not Advisor A's draft.
    fireEvent.click(getByTestId('id-ed-slot-toggle-slot_1'));
    expect((getByTestId('id-ed-slot-textarea-slot_1') as HTMLTextAreaElement).value).toBe('Init B');
  });

  it('preserves Settings unsaved drafts when saving shared identity and disables Save for unpersisted slots (P0 #8)', async () => {
    const initialConfig: AdvisoryCouncilConfig = {
      templateId: 'lightweight_1',
      sharedIdentity: 'Shared v1',
      slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', roleGuidance: 'Focus edge', sessionName: 'deck_sub_1' }],
      updatedAt: 1000,
    };
    apiMocks.fetchAdvisoryCouncilConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: 5,
      config: initialConfig,
    });
    apiMocks.updateAdvisoryCouncilIdentities.mockResolvedValue({
      ok: true,
      config: { ...initialConfig, sharedIdentity: 'Shared v2', updatedAt: 2000 },
    });

    const { getByTestId } = render(h(AdvisoryCouncilSettingsSection, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      isMainSession: true,
      initialConfig,
    }));

    await waitFor(() => {
      expect(apiMocks.fetchAdvisoryCouncilConfig).toHaveBeenCalledWith(
        'srv_1',
        'deck_app_brain',
        null,
        { includeIdentities: true },
      );
    });

    // Make Settings dirty by editing slot_1 label and adding a new unpersisted slot_2.
    fireEvent.input(getByTestId('advisory-council-role-input-slot_1'), { target: { value: 'Renamed Role' } });
    fireEvent.click(getByTestId('advisory-council-add-btn'));

    // Individual save on unpersisted slot_2 MUST be disabled.
    fireEvent.click(getByTestId('advisory-council-identity-slot-toggle-slot_2'));
    expect((getByTestId('advisory-council-identity-slot-save-slot_2') as HTMLButtonElement).disabled).toBe(true);

    // Save Shared Identity -> dirty Settings edits (renamed label + slot_2 + Save button) MUST survive!
    fireEvent.click(getByTestId('advisory-council-identity-shared-toggle'));
    fireEvent.input(getByTestId('advisory-council-identity-shared-textarea'), { target: { value: 'Shared v2' } });
    fireEvent.click(getByTestId('advisory-council-identity-shared-save'));

    await waitFor(() => {
      expect(apiMocks.updateAdvisoryCouncilIdentities).toHaveBeenCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', sharedIdentity: 'Shared v2' },
        null,
      );
    });
    expect((getByTestId('advisory-council-role-input-slot_1') as HTMLInputElement).value).toBe('Renamed Role');
    expect(getByTestId('advisory-council-slot-slot_2')).toBeTruthy();
    expect(getByTestId('advisory-council-save-btn')).toBeTruthy();
  });

  it('displays adopted custom individual identity from slotIdentities in QuickCollabCouncilTab and locks over-limit text (P0 #3)', async () => {
    const adoptedConfig: AdvisoryCouncilConfig = {
      templateId: null,
      slots: [
        { slotId: 'slot_1', roleKey: 'custom', roleLabel: 'Adopted One', sessionName: 'deck_sub_a', adopted: true },
        { slotId: 'slot_2', roleKey: 'huge', roleLabel: 'Huge One', sessionName: 'deck_sub_h', adopted: true },
      ],
      updatedAt: 1000,
    };
    apiMocks.fetchAdoptableSubSessions.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      adoptableSubSessions: [],
      daemonOffline: false,
    });
    apiMocks.fetchAdvisoryCouncilConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: 5,
      config: adoptedConfig,
      slotIdentities: {
        slot_1: { content: 'Adopted custom rules loaded live', source: 'custom', overLimit: false, sessionName: 'deck_sub_a' },
        slot_2: { content: 'x'.repeat(2100), source: 'custom', overLimit: true, sessionName: 'deck_sub_h' },
      },
    });

    const { getByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      config: adoptedConfig,
      councilMembers: [],
      onConfigUpdated: vi.fn(),
      onCloseModal: vi.fn(),
    }));

    await waitFor(() => {
      expect(apiMocks.fetchAdvisoryCouncilConfig).toHaveBeenCalledWith(
        'srv_1',
        'deck_app_brain',
        null,
        { includeIdentities: true },
      );
    });

    fireEvent.click(getByTestId('council-modal-identity-editor-slot-toggle-slot_1'));
    expect((getByTestId('council-modal-identity-editor-slot-textarea-slot_1') as HTMLTextAreaElement).value).toBe(
      'Adopted custom rules loaded live',
    );

    fireEvent.click(getByTestId('council-modal-identity-editor-slot-toggle-slot_2'));
    expect((getByTestId('council-modal-identity-editor-slot-textarea-slot_2') as HTMLTextAreaElement).readOnly).toBe(true);
    expect((getByTestId('council-modal-identity-editor-slot-save-slot_2') as HTMLButtonElement).disabled).toBe(true);
  });

  it('rejects stale snapshots belonging to a previous session when a slot is rebound (R3 P0 #5)', () => {
    const slotB = {
      slotId: 'adopted_1',
      roleKey: 'custom',
      roleLabel: 'Advisor B',
      roleGuidance: 'B text',
      sessionName: 'deck_sub_b',
      adopted: true,
    };
    const staleSnapshots = {
      adopted_1: { content: 'A text', source: 'custom' as const, overLimit: false, sessionName: 'deck_sub_a' },
    };
    expect(resolveSlotServerValue(slotB, staleSnapshots)).toEqual({ value: 'B text', overLimit: false });
    expect(pruneSlotIdentitiesForSlots(staleSnapshots, [slotB])).toEqual({});

    const { getByTestId } = render(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: { templateId: null, slots: [slotB], updatedAt: 1000 },
      slotIdentities: staleSnapshots,
      onConfigUpdated: vi.fn(),
      testIdPrefix: 'rebind-snap',
    }));
    fireEvent.click(getByTestId('rebind-snap-slot-toggle-adopted_1'));
    expect((getByTestId('rebind-snap-slot-textarea-adopted_1') as HTMLTextAreaElement).value).toBe('B text');
  });

  it('ships complete advisoryCouncil.identity keys across all 7 locales without banned jargon', () => {
    const baseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/i18n/locales');
    const enJson = JSON.parse(readFileSync(path.join(baseDir, 'en.json'), 'utf8'));
    const enKeys = Object.keys(enJson.advisoryCouncil.identity).sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(15);

    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(path.join(baseDir, `${locale}.json`), 'utf8'));
      const keys = Object.keys(json.advisoryCouncil.identity ?? {}).sort();
      expect(keys, `missing keys in ${locale}`).toEqual(enKeys);
      const serialized = JSON.stringify(json.advisoryCouncil.identity);
      expect(serialized, `banned term in ${locale}`).not.toMatch(/副脑|\bL[012]\b/);
    }
  });
});
