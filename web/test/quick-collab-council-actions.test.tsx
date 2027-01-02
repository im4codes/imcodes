/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdvisoryCouncilConfig, AdvisoryCouncilSlotConfig } from '@shared/advisory-council.js';

const mocks = vi.hoisted(() => ({
  fetchAdvisoryCouncilConfig: vi.fn(),
  fetchAdoptableSubSessions: vi.fn(),
  adoptAdvisoryCouncilSubSession: vi.fn(),
  detachAdvisoryCouncilSlot: vi.fn(),
  applyAdvisoryCouncilConfig: vi.fn(),
  useAgentAvailability: vi.fn(),
  useTransportModelsForAgents: vi.fn(),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  fetchAdvisoryCouncilConfig: mocks.fetchAdvisoryCouncilConfig,
  fetchAdoptableSubSessions: mocks.fetchAdoptableSubSessions,
  adoptAdvisoryCouncilSubSession: mocks.adoptAdvisoryCouncilSubSession,
  detachAdvisoryCouncilSlot: mocks.detachAdvisoryCouncilSlot,
  applyAdvisoryCouncilConfig: mocks.applyAdvisoryCouncilConfig,
}));

vi.mock('../src/hooks/useAgentAvailability.js', () => ({
  useAgentAvailability: mocks.useAgentAvailability,
}));

vi.mock('../src/hooks/useTransportModels.js', () => ({
  useTransportModelsForAgents: mocks.useTransportModelsForAgents,
  formatTransportModelLabel: (m: string | { label?: string; id?: string }) => (typeof m === 'string' ? m : (m.label || m.id || '')),
  getStaticFallbackModels: () => null,
  readCachedTransportModels: () => null,
  resolveTransportModelCatalogKey: (_ws: unknown, agentType: string) => ({ scope: 'srv_1', catalogIdentity: agentType }),
}));

vi.mock('../src/components/AdvisoryCouncilIdentityEditor.js', () => ({
  AdvisoryCouncilIdentityEditor: () => h('div', { 'data-testid': 'mock-identity-editor' }),
  pruneSlotIdentitiesForSlots: (prev: Record<string, unknown>) => prev,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) => {
      if (typeof opts === 'string') return opts;
      if (key === 'advisoryCouncil.modal.openChatButton') return 'Open chat';
      if (key === 'advisoryCouncil.modal.switchModelButton') return 'Switch model';
      if (key === 'advisoryCouncil.modal.modelPickerApply') return 'Apply';
      if (key === 'advisoryCouncil.modal.modelPickerCurrentSuffix') return '(current)';
      if (key === 'advisoryCouncil.modal.modelSwitchedNotice' && opts) return `Switched ${opts.name} to ${opts.model}.`;
      return key;
    },
  }),
}));

import { QuickCollabCouncilTab } from '../src/components/QuickCollabCouncilTab.js';

const baseConfig: AdvisoryCouncilConfig = {
  templateId: 'ops_infra_2',
  slots: [
    {
      slotId: 'slot_1',
      roleKey: 'reliability_ops',
      roleLabel: 'Reliability',
      stance: 'Check rollback safety',
      agentType: 'claude-code-sdk',
      model: 'claude-sonnet-4-6',
      sessionName: 'deck_sub_adv_1',
      adopted: false,
    },
    {
      slotId: 'slot_2',
      roleKey: 'security_boundary',
      roleLabel: 'Security',
      agentType: 'codex-sdk',
      model: 'gpt-5',
      sessionName: null,
      adopted: false,
    },
  ],
  updatedAt: 1000,
};

describe('QuickCollabCouncilTab advisor card Open Chat and Switch Model actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchAdvisoryCouncilConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: 5,
      config: baseConfig,
    });
    mocks.fetchAdoptableSubSessions.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      adoptableSubSessions: [],
      daemonOffline: false,
    });
    mocks.useAgentAvailability.mockReturnValue({
      availability: {
        'claude-code-sdk': { installed: true, loggedIn: true },
        'codex-sdk': { installed: true, loggedIn: true },
      },
      detecting: false,
      probeFailed: false,
      refresh: vi.fn(),
    });
    mocks.useTransportModelsForAgents.mockReturnValue({
      'claude-code-sdk': {
        hasLiveCatalog: true,
        models: [
          { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
          { id: 'claude-opus-4-6', label: 'Opus 4.6' },
        ],
      },
      'codex-sdk': {
        hasLiveCatalog: true,
        models: [
          { id: 'gpt-5', label: 'GPT-5' },
        ],
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('jumps directly to advisor sub-session and hides Open Chat when sessionName is missing', async () => {
    const onJump = vi.fn();
    const onCloseModal = vi.fn();
    const onConfigUpdated = vi.fn();

    const { getByTestId, queryByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      ws: {} as never,
      config: baseConfig,
      councilMembers: [],
      onConfigUpdated,
      onJump,
      onCloseModal,
    }));

    expect(queryByTestId('council-modal-open-chat-slot_2')).toBeNull();
    fireEvent.click(getByTestId('council-modal-open-chat-slot_1'));
    expect(onJump).toHaveBeenCalledWith({
      serverId: 'srv_1',
      sessionName: 'deck_sub_adv_1',
      requireOnline: true,
    });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });

  it('switches an advisor slot model while preserving all other slots and role metadata', async () => {
    const updatedConfig: AdvisoryCouncilConfig = {
      ...baseConfig,
      slots: [
        { ...baseConfig.slots[0]!, agentType: 'claude-code-sdk', model: 'claude-opus-4-6' },
        baseConfig.slots[1]!,
      ],
      updatedAt: 2000,
    };
    mocks.applyAdvisoryCouncilConfig.mockResolvedValue({ ok: true, config: updatedConfig });
    const onConfigUpdated = vi.fn();

    const { getByTestId, queryByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      ws: {} as never,
      config: baseConfig,
      councilMembers: [],
      onConfigUpdated,
      onCloseModal: vi.fn(),
    }));

    fireEvent.click(getByTestId('council-modal-switch-model-slot_1'));
    const select = getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement;
    expect(select.options.length).toBeGreaterThanOrEqual(3);

    // Apply stays disabled while selection equals current model.
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(select, { target: { value: 'claude-code-sdk\0claude-opus-4-6' } });
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(getByTestId('council-modal-model-save-slot_1'));
    await waitFor(() => {
      const { adopted: _stripped, ...slot0Base } = baseConfig.slots[0]!;
      expect(mocks.applyAdvisoryCouncilConfig).toHaveBeenCalledWith(
        'srv_1',
        {
          sessionName: 'deck_app_brain',
          templateId: 'ops_infra_2',
          slots: [
            {
              ...slot0Base,
              agentType: 'claude-code-sdk',
              model: 'claude-opus-4-6',
            },
            baseConfig.slots[1]!,
          ],
        },
        null,
      );
    });
    expect(onConfigUpdated).toHaveBeenCalledWith(updatedConfig);
    expect(queryByTestId('council-modal-model-picker-slot_1')).toBeNull();
    expect(getByTestId('council-modal-notice').textContent).toContain('Opus 4.6');
  });

  it('keeps picker open and shows error message on failed model switch', async () => {
    mocks.applyAdvisoryCouncilConfig.mockResolvedValue({
      ok: false,
      error: 'advisory_council_daemon_offline',
      message: 'daemon offline',
    });

    const { getByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      ws: {} as never,
      config: baseConfig,
      councilMembers: [],
      onConfigUpdated: vi.fn(),
      onCloseModal: vi.fn(),
    }));

    fireEvent.click(getByTestId('council-modal-switch-model-slot_1'));
    fireEvent.change(getByTestId('council-modal-model-select-slot_1'), {
      target: { value: 'codex-sdk\0gpt-5' },
    });
    fireEvent.click(getByTestId('council-modal-model-save-slot_1'));

    await waitFor(() => {
      expect(getByTestId('council-modal-error')).toBeTruthy();
    });
    expect(getByTestId('council-modal-model-picker-slot_1')).toBeTruthy();
  });

  it('preserves current model option and shows unavailable hint when host ws is missing', async () => {
    mocks.useAgentAvailability.mockReturnValue({
      availability: null,
      detecting: false,
      probeFailed: false,
      refresh: vi.fn(),
    });
    mocks.useTransportModelsForAgents.mockReturnValue({});

    const { getByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      ws: null,
      config: baseConfig,
      councilMembers: [],
      onConfigUpdated: vi.fn(),
      onCloseModal: vi.fn(),
    }));

    fireEvent.click(getByTestId('council-modal-switch-model-slot_1'));
    expect(getByTestId('council-modal-model-unavailable-slot_1')).toBeTruthy();
    const select = getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement;
    expect(select.options.length).toBe(1);
    expect(select.options[0]!.textContent).toContain('claude-sonnet-4-6');
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(true);
  });

  it('resets draft when catalog drops selected option or becomes unavailable and disables picker during other busy mutations', async () => {
    const onApplyMock = vi.fn();
    const { CouncilAdvisorModelPicker } = await import('../src/components/CouncilAdvisorModelPicker.js');

    const slot = baseConfig.slots[0]!;
    const { getByTestId, rerender } = render(h(CouncilAdvisorModelPicker, {
      slot,
      availableModels: [
        { agentType: 'agy-sdk', providerFamily: 'google', model: 'candidate-1', label: 'AGY Candidate' },
      ],
      availabilityStatus: 'ready',
      busy: false,
      globalDisabled: false,
      onApply: onApplyMock,
      onCancel: vi.fn(),
    }));

    const select = getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'agy-sdk\0candidate-1' } });
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(false);

    // Replace catalog with a different model; stale draft must fall back to current and disable Apply.
    rerender(h(CouncilAdvisorModelPicker, {
      slot,
      availableModels: [
        { agentType: 'codex-sdk', providerFamily: 'openai', model: 'newcatalog-1', label: 'New Catalog' },
      ],
      availabilityStatus: 'ready',
      busy: false,
      globalDisabled: false,
      onApply: onApplyMock,
      onCancel: vi.fn(),
    }));
    await waitFor(() => {
      expect((getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement).selectedIndex).toBe(0);
    });
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByTestId('council-modal-model-save-slot_1'));
    expect(onApplyMock).not.toHaveBeenCalled();

    // Unavailable empty catalog also locks select & Apply.
    rerender(h(CouncilAdvisorModelPicker, {
      slot,
      availableModels: [],
      availabilityStatus: 'unavailable',
      busy: false,
      globalDisabled: false,
      onApply: onApplyMock,
      onCancel: vi.fn(),
    }));
    expect((getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement).disabled).toBe(true);
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByTestId('council-modal-model-save-slot_1'));
    expect(onApplyMock).not.toHaveBeenCalled();

    // Rebinding the same slotId to another session resets draft to current.
    rerender(h(CouncilAdvisorModelPicker, {
      slot,
      availableModels: [
        { agentType: 'agy-sdk', providerFamily: 'google', model: 'candidate-1', label: 'AGY Candidate' },
      ],
      availabilityStatus: 'ready',
      busy: false,
      globalDisabled: false,
      onApply: onApplyMock,
      onCancel: vi.fn(),
    }));
    fireEvent.change(getByTestId('council-modal-model-select-slot_1'), {
      target: { value: 'agy-sdk\0candidate-1' },
    });
    rerender(h(CouncilAdvisorModelPicker, {
      slot: { ...slot, sessionName: 'deck_sub_rebound_1' },
      availableModels: [
        { agentType: 'agy-sdk', providerFamily: 'google', model: 'candidate-1', label: 'AGY Candidate' },
      ],
      availabilityStatus: 'ready',
      busy: false,
      globalDisabled: false,
      onApply: onApplyMock,
      onCancel: vi.fn(),
    }));
    await waitFor(() => {
      expect((getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement).selectedIndex).toBe(0);
    });

    // Global busy lock disables select, Apply, and Cancel even when this slot is not the active submitter.
    rerender(h(CouncilAdvisorModelPicker, {
      slot,
      availableModels: [
        { agentType: 'agy-sdk', providerFamily: 'google', model: 'candidate-1', label: 'AGY Candidate' },
      ],
      availabilityStatus: 'ready',
      busy: false,
      globalDisabled: true,
      onApply: onApplyMock,
      onCancel: vi.fn(),
    }));
    expect((getByTestId('council-modal-model-select-slot_1') as HTMLSelectElement).disabled).toBe(true);
    expect((getByTestId('council-modal-model-save-slot_1') as HTMLButtonElement).disabled).toBe(true);
    expect((getByTestId('council-modal-model-cancel-slot_1') as HTMLButtonElement).disabled).toBe(true);
  });

  it('clears adopted flag when switching an adopted slot model and stops loading after silent refresh wins', async () => {
    let resolveInitialAdoptable!: (val: unknown) => void;
    const initialAdoptablePromise = new Promise((resolve) => {
      resolveInitialAdoptable = resolve;
    });
    mocks.fetchAdoptableSubSessions
      .mockReturnValueOnce(initialAdoptablePromise)
      .mockResolvedValueOnce({
        serverId: 'srv_1',
        sessionName: 'deck_app_brain',
        adoptableSubSessions: [],
        daemonOffline: false,
      });

    const adoptedConfig: AdvisoryCouncilConfig = {
      ...baseConfig,
      slots: [
        { ...baseConfig.slots[0]!, adopted: true },
        baseConfig.slots[1]!,
      ],
    };
    const nextConfig: AdvisoryCouncilConfig = {
      ...adoptedConfig,
      slots: [
        { ...baseConfig.slots[0]!, model: 'claude-opus-4-6' },
        baseConfig.slots[1]!,
      ],
      updatedAt: 3000,
    };
    mocks.applyAdvisoryCouncilConfig.mockResolvedValue({ ok: true, config: nextConfig });

    const { getByTestId, queryByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      ws: {} as never,
      config: adoptedConfig,
      councilMembers: [],
      onConfigUpdated: vi.fn(),
      onCloseModal: vi.fn(),
    }));

    // Switch adopted slot's model while initial adoptable load is still pending.
    fireEvent.click(getByTestId('council-modal-switch-model-slot_1'));
    fireEvent.change(getByTestId('council-modal-model-select-slot_1'), {
      target: { value: 'claude-code-sdk\0claude-opus-4-6' },
    });
    fireEvent.click(getByTestId('council-modal-model-save-slot_1'));

    await waitFor(() => {
      expect(mocks.applyAdvisoryCouncilConfig).toHaveBeenCalled();
    });
    const sentBody = mocks.applyAdvisoryCouncilConfig.mock.calls[0]![1] as { slots: AdvisoryCouncilSlotConfig[] };
    expect(sentBody.slots[0]!.adopted).toBeUndefined();

    // Fast silent empty refresh MUST clear loading spinner and show empty state.
    await waitFor(() => {
      expect(getByTestId('council-modal-adopt-empty')).toBeTruthy();
    });

    // Delayed initial load resolving afterwards must NOT re-populate stale data.
    resolveInitialAdoptable({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      adoptableSubSessions: [{ sessionName: 'deck_sub_stale', label: 'Stale', agentType: 'codex-sdk', state: 'idle', inOpenPair: false }],
      daemonOffline: false,
    });
    await Promise.resolve();
    expect(queryByTestId('council-modal-adoptable-deck_sub_stale')).toBeNull();
    expect(getByTestId('council-modal-adopt-empty')).toBeTruthy();
  });

  it('clears loading spinner and shows offline state when silent refresh after model switch fails', async () => {
    let resolveInitial!: (val: unknown) => void;
    mocks.fetchAdoptableSubSessions
      .mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve; }))
      .mockRejectedValueOnce(new Error('offline'));
    mocks.applyAdvisoryCouncilConfig.mockResolvedValue({
      ok: true,
      config: {
        ...baseConfig,
        slots: [{ ...baseConfig.slots[0]!, model: 'claude-opus-4-6' }, baseConfig.slots[1]!],
        updatedAt: 4000,
      },
    });

    const { getByTestId } = render(h(QuickCollabCouncilTab, {
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_app_brain',
      ws: {} as never,
      config: baseConfig,
      councilMembers: [],
      onConfigUpdated: vi.fn(),
      onCloseModal: vi.fn(),
    }));

    fireEvent.click(getByTestId('council-modal-switch-model-slot_1'));
    fireEvent.change(getByTestId('council-modal-model-select-slot_1'), {
      target: { value: 'claude-code-sdk\0claude-opus-4-6' },
    });
    fireEvent.click(getByTestId('council-modal-model-save-slot_1'));

    await waitFor(() => {
      expect(getByTestId('council-modal-offline')).toBeTruthy();
    });
    resolveInitial({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      adoptableSubSessions: [],
      daemonOffline: false,
    });
  });
});
