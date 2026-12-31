/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { ADVISORY_COUNCIL_MAX_ADVISORS } from '@shared/advisory-council.js';

const mockFetchConfig = vi.fn();
const mockApplyConfig = vi.fn();
const mockRemoveSlot = vi.fn();

vi.mock('../src/api/advisory-council.js', () => ({
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => mockFetchConfig(...args),
  applyAdvisoryCouncilConfig: (...args: unknown[]) => mockApplyConfig(...args),
  removeAdvisoryCouncilSlot: (...args: unknown[]) => mockRemoveSlot(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import {
  AdvisoryCouncilSettingsSection,
  type AdvisoryCouncilModelOption,
} from '../src/components/AdvisoryCouncilSettingsSection.js';
import { __resetAdvisoryCouncilStoreForTests } from '../src/stores/advisory-council-store.js';

const SAMPLE_MODELS: AdvisoryCouncilModelOption[] = [
  { agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-sonnet-4', label: 'Claude · Sonnet 4' },
  { agentType: 'agy-sdk', providerFamily: 'google', model: 'gemini-2.5-pro', label: 'AGY · Gemini 2.5 Pro' },
  { agentType: 'codex-sdk', providerFamily: 'openai', model: 'gpt-5', label: 'Codex · GPT-5' },
];

describe('AdvisoryCouncilSettingsSection', () => {
  let setItemSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetAdvisoryCouncilStoreForTests();
    mockFetchConfig.mockReset();
    mockApplyConfig.mockReset();
    mockRemoveSlot.mockReset();
    mockFetchConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
      config: { templateId: null, slots: [], updatedAt: 1000 },
    });
    setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  });

  afterEach(() => {
    setItemSpy.mockRestore();
    cleanup();
  });

  it('hides completely for sub-sessions', () => {
    const { queryByTestId } = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_sub_worker"
        isMainSession={false}
        availableModels={SAMPLE_MODELS}
      />,
    );
    expect(queryByTestId('advisory-council-settings')).toBeNull();
    expect(mockFetchConfig).not.toHaveBeenCalled();
  });

  it('applies presets with heterogeneous cross-vendor models, enforces max 5 advisors, supports remove/save, and avoids localStorage writes', async () => {
    mockApplyConfig.mockImplementation(async (_serverId: string, body: { templateId: string | null; slots: unknown[] }) => ({
      ok: true,
      config: {
        templateId: body.templateId,
        slots: body.slots,
        updatedAt: Date.now(),
      },
    }));
    mockRemoveSlot.mockResolvedValueOnce({
      ok: true,
      config: {
        templateId: 'general_3',
        slots: [
          { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Architecture' },
          { slotId: 'slot_2', roleKey: 'risk_auditor', roleLabel: 'Risk' },
        ],
        updatedAt: Date.now(),
      },
    });

    const { getByTestId } = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_app_brain"
        isMainSession={true}
        brainAgentType="codex-sdk"
        brainProviderFamily="openai"
        brainModel="gpt-5"
        availableModels={SAMPLE_MODELS}
      />,
    );

    await waitFor(() => {
      expect(getByTestId('advisory-council-empty-state')).toBeTruthy();
    });

    // All 7 preset chips render (off + 6 templates).
    expect(getByTestId('advisory-council-preset-off')).toBeTruthy();
    expect(getByTestId('advisory-council-preset-lightweight_1')).toBeTruthy();
    expect(getByTestId('advisory-council-preset-ops_infra_2')).toBeTruthy();
    expect(getByTestId('advisory-council-preset-general_3')).toBeTruthy();
    expect(getByTestId('advisory-council-preset-engineering_3')).toBeTruthy();
    expect(getByTestId('advisory-council-preset-product_growth_3')).toBeTruthy();
    expect(getByTestId('advisory-council-preset-executive_5')).toBeTruthy();

    // 1-click apply General (3): selects cross-vendor models (anthropic, google) before brain's openai.
    fireEvent.click(getByTestId('advisory-council-preset-general_3'));
    await waitFor(() => {
      expect(mockApplyConfig).toHaveBeenCalledTimes(1);
    });
    const applyArgs = mockApplyConfig.mock.calls[0]!;
    expect(applyArgs[0]).toBe('srv_1');
    expect(applyArgs[1].templateId).toBe('general_3');
    expect(applyArgs[1].slots).toHaveLength(3);
    expect(applyArgs[1].slots[0].agentType).toBe('claude-code-sdk');
    expect(applyArgs[1].slots[1].agentType).toBe('agy-sdk');

    // Remove persisted slot_3 calls DELETE endpoint.
    fireEvent.click(getByTestId('advisory-council-remove-slot_3'));
    await waitFor(() => {
      expect(mockRemoveSlot).toHaveBeenCalledWith('srv_1', 'deck_app_brain', 'slot_3', undefined);
    });

    // Add advisors until 5/5 cap disables the add button.
    fireEvent.click(getByTestId('advisory-council-add-btn'));
    fireEvent.click(getByTestId('advisory-council-add-btn'));
    fireEvent.click(getByTestId('advisory-council-add-btn'));
    const addBtn = getByTestId('advisory-council-add-btn') as HTMLButtonElement;
    expect(addBtn.disabled).toBe(true);
    expect(getByTestId('advisory-council-slot-count').textContent).toContain('"count":5');

    // Advanced collapsible block renders read-only defaults honestly when backend omits fields.
    fireEvent.click(getByTestId('advisory-council-advanced-toggle'));
    const visSelect = getByTestId('advisory-council-visibility-select') as HTMLSelectElement;
    const timeoutInput = getByTestId('advisory-council-timeout-input') as HTMLInputElement;
    expect(visSelect.value).toBe('blind');
    expect(visSelect.disabled).toBe(true);
    expect(timeoutInput.value).toBe('75');
    expect(timeoutInput.disabled).toBe(true);
    expect(getByTestId('advisory-council-advanced-readonly-note')).toBeTruthy();

    // Save edited config omits unsupported advanced fields.
    fireEvent.click(getByTestId('advisory-council-save-btn'));
    await waitFor(() => {
      expect(mockApplyConfig).toHaveBeenCalledTimes(2);
    });
    const savePayload = mockApplyConfig.mock.calls[1]![1] as Record<string, unknown>;
    expect(savePayload.slots).toHaveLength(5);
    expect('defaultVisibility' in savePayload).toBe(false);
    expect('timeoutSec' in savePayload).toBe(false);

    // ZERO localStorage writes anywhere.
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('enables, saves, and rehydrates advanced settings when backend config includes them', async () => {
    const serverConfig = {
      templateId: 'lightweight_1',
      slots: [{ slotId: 'slot_1', roleKey: 'reviewer', roleLabel: 'Reviewer' }],
      defaultVisibility: 'blind',
      timeoutSec: 60,
      updatedAt: 1000,
    };
    mockFetchConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
      config: serverConfig,
    });
    mockApplyConfig.mockImplementation(async (_serverId: string, body: Record<string, unknown>) => ({
      ok: true,
      config: {
        templateId: body.templateId ?? null,
        slots: body.slots ?? [],
        defaultVisibility: body.defaultVisibility,
        timeoutSec: body.timeoutSec,
        updatedAt: 2000,
      },
    }));

    const first = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_app_brain"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await waitFor(() => {
      expect(first.getByTestId('advisory-council-slot-slot_1')).toBeTruthy();
    });

    fireEvent.click(first.getByTestId('advisory-council-advanced-toggle'));
    const visSelect = first.getByTestId('advisory-council-visibility-select') as HTMLSelectElement;
    const timeoutInput = first.getByTestId('advisory-council-timeout-input') as HTMLInputElement;
    expect(visSelect.disabled).toBe(false);
    expect(timeoutInput.disabled).toBe(false);
    expect(first.queryByTestId('advisory-council-advanced-readonly-note')).toBeNull();

    visSelect.value = 'public';
    visSelect.dispatchEvent(new Event('change', { bubbles: true }));
    fireEvent.input(timeoutInput, { target: { value: '999' } });
    expect(timeoutInput.value).toBe('300');

    fireEvent.click(first.getByTestId('advisory-council-save-btn'));
    await waitFor(() => {
      expect(mockApplyConfig).toHaveBeenCalledTimes(1);
    });
    expect(mockApplyConfig.mock.calls[0]![1]).toMatchObject({
      defaultVisibility: 'public',
      timeoutSec: 300,
    });

    // Reopen hydrates persisted public/300 from backend response.
    mockFetchConfig.mockResolvedValue({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
      config: {
        ...serverConfig,
        defaultVisibility: 'public',
        timeoutSec: 300,
        updatedAt: 2000,
      },
    });
    first.unmount();

    const reopened = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_app_brain"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await waitFor(() => {
      expect(reopened.getByTestId('advisory-council-slot-slot_1')).toBeTruthy();
    });
    fireEvent.click(reopened.getByTestId('advisory-council-advanced-toggle'));
    expect((reopened.getByTestId('advisory-council-visibility-select') as HTMLSelectElement).value).toBe('public');
    expect((reopened.getByTestId('advisory-council-timeout-input') as HTMLInputElement).value).toBe('300');

    // If an older server strips advanced fields from the apply response, do NOT show a misleading saved toast.
    mockApplyConfig.mockResolvedValueOnce({
      ok: true,
      config: {
        templateId: 'lightweight_1',
        slots: [{ slotId: 'slot_1', roleKey: 'reviewer', roleLabel: 'Reviewer' }],
        updatedAt: 3000,
      },
    });
    const timeoutReopen = reopened.getByTestId('advisory-council-timeout-input') as HTMLInputElement;
    fireEvent.input(timeoutReopen, { target: { value: '120' } });
    fireEvent.click(reopened.getByTestId('advisory-council-save-btn'));
    await waitFor(() => {
      expect(reopened.getByTestId('advisory-council-advanced-readonly-note')).toBeTruthy();
    });
    expect(reopened.queryByTestId('advisory-council-notice')).toBeNull();
  });

  it('disables controls during initial load, ignores delayed GET after session switch, and preserves drafts when removing persisted slots', async () => {
    let resolveDelayedA!: (val: unknown) => void;
    mockFetchConfig.mockImplementation((_serverId: string, sessionName: string) => {
      if (sessionName === 'deck_session_a') {
        return new Promise((res) => {
          resolveDelayedA = res;
        });
      }
      return Promise.resolve({
        serverId: 'srv_1',
        sessionName,
        maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
        config: {
          templateId: null,
          slots: [{ slotId: 'slot_a', roleKey: 'architect', roleLabel: 'Architect A' }],
          updatedAt: 1000,
        },
      });
    });
    mockApplyConfig.mockImplementation(async (_serverId: string, body: { templateId: string | null; slots: unknown[] }) => ({
      ok: true,
      config: {
        templateId: body.templateId,
        slots: body.slots,
        updatedAt: 2000,
      },
    }));

    const view = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_session_a"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
      />,
    );

    // Controls are disabled while initial GET is pending.
    expect((view.getByTestId('advisory-council-add-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByTestId('advisory-council-preset-general_3') as HTMLButtonElement).disabled).toBe(true);

    // Switch session before A's GET resolves; delayed response for A must not overwrite B.
    view.rerender(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_session_b"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId('advisory-council-slot-slot_a')).toBeTruthy();
    });

    resolveDelayedA({
      serverId: 'srv_1',
      sessionName: 'deck_session_a',
      maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
      config: {
        templateId: 'executive_5',
        slots: [{ slotId: 'slot_stale', roleKey: 'stale', roleLabel: 'Stale A' }],
        updatedAt: 9999,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(view.getByTestId('advisory-council-slot-slot_a')).toBeTruthy();
    expect(view.queryByTestId('advisory-council-slot-slot_stale')).toBeNull();

    // Add draft B, then remove persisted slot_a: must keep draft B and NOT call DELETE.
    fireEvent.click(view.getByTestId('advisory-council-add-btn'));
    expect(view.getByTestId('advisory-council-slot-count').textContent).toContain('"count":2');
    fireEvent.click(view.getByTestId('advisory-council-remove-slot_a'));
    expect(mockRemoveSlot).not.toHaveBeenCalled();
    expect(view.queryByTestId('advisory-council-slot-slot_a')).toBeNull();
    expect(view.getByTestId('advisory-council-slot-count').textContent).toContain('"count":1');
    expect(view.getByTestId('advisory-council-save-btn')).toBeTruthy();

    // Saving commits only the remaining draft slot B.
    fireEvent.click(view.getByTestId('advisory-council-save-btn'));
    await waitFor(() => {
      expect(mockApplyConfig).toHaveBeenCalledTimes(1);
    });
    const savedSlots = mockApplyConfig.mock.calls[0]![1].slots as Array<{ slotId: string }>;
    expect(savedSlots).toHaveLength(1);
    expect(savedSlots[0]!.slotId).not.toBe('slot_a');
  });

  it('preserves active drafts and in-flight saves when parent re-renders with new equal-value initialConfig references, while resetting on real session switch', async () => {
    const makeInitialConfig = () => ({
      templateId: 'lightweight_1',
      slots: [{ slotId: 'slot_1', roleKey: 'reviewer', roleLabel: 'old' }],
      defaultVisibility: 'blind' as const,
      timeoutSec: 75,
      updatedAt: 1000,
    });
    mockFetchConfig.mockImplementation(async (_serverId: string, sessionName: string) => ({
      serverId: 'srv_1',
      sessionName,
      maxAdvisors: ADVISORY_COUNCIL_MAX_ADVISORS,
      config: sessionName === 'deck_session_a'
        ? makeInitialConfig()
        : {
            templateId: null,
            slots: [{ slotId: 'slot_b', roleKey: 'ops', roleLabel: 'Other Session' }],
            defaultVisibility: 'blind' as const,
            timeoutSec: 75,
            updatedAt: 2000,
          },
    }));

    let resolveSave!: (val: unknown) => void;
    mockApplyConfig.mockImplementationOnce(() => new Promise((res) => {
      resolveSave = res;
    }));

    const view = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_session_a"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
        initialConfig={makeInitialConfig()}
      />,
    );
    await waitFor(() => {
      expect((view.getByTestId('advisory-council-role-input-slot_1') as HTMLInputElement).value).toBe('old');
      expect((view.getByTestId('advisory-council-role-input-slot_1') as HTMLInputElement).disabled).toBe(false);
    });
    expect(mockFetchConfig).toHaveBeenCalledTimes(1);

    // Edit role label from "old" to "draft", then re-render with a fresh equal-value initialConfig object.
    const roleInput = view.getByTestId('advisory-council-role-input-slot_1') as HTMLInputElement;
    fireEvent.input(roleInput, { target: { value: 'draft' } });
    expect(roleInput.value).toBe('draft');

    view.rerender(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_session_a"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
        initialConfig={makeInitialConfig()}
      />,
    );
    await Promise.resolve();
    expect((view.getByTestId('advisory-council-role-input-slot_1') as HTMLInputElement).value).toBe('draft');
    expect(view.getByTestId('advisory-council-save-btn')).toBeTruthy();
    expect(mockFetchConfig).toHaveBeenCalledTimes(1);

    // Start saving; parent re-renders with yet another new initialConfig reference while save is in flight.
    fireEvent.click(view.getByTestId('advisory-council-save-btn'));
    expect(mockApplyConfig).toHaveBeenCalledTimes(1);
    view.rerender(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_session_a"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
        initialConfig={makeInitialConfig()}
      />,
    );
    resolveSave({
      ok: true,
      config: {
        templateId: 'lightweight_1',
        slots: [{ slotId: 'slot_1', roleKey: 'reviewer', roleLabel: 'draft' }],
        defaultVisibility: 'blind',
        timeoutSec: 75,
        updatedAt: 3000,
      },
    });
    await waitFor(() => {
      expect(view.getByTestId('advisory-council-notice')).toBeTruthy();
    });
    expect((view.getByTestId('advisory-council-role-input-slot_1') as HTMLInputElement).value).toBe('draft');
    expect(view.queryByTestId('advisory-council-save-btn')).toBeNull();
    expect(mockFetchConfig).toHaveBeenCalledTimes(1);

    // Real session switch resets cleanly and fetches the new session's config.
    view.rerender(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_session_b"
        isMainSession={true}
        availableModels={SAMPLE_MODELS}
        initialConfig={undefined}
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId('advisory-council-slot-slot_b')).toBeTruthy();
    });
    expect(mockFetchConfig).toHaveBeenCalledTimes(2);
    expect(view.queryByTestId('advisory-council-slot-slot_1')).toBeNull();
  });

  it('defines identical advisoryCouncil keys across all 7 locales with zero forbidden terms or marketing domains', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...flatten(v as Record<string, unknown>, key));
        } else {
          out.push(key);
        }
      }
      return out.sort();
    };
    const readBlock = (locale: string) => {
      const raw = readFileSync(resolve(import.meta.dirname, `../src/i18n/locales/${locale}.json`), 'utf8');
      const parsed = JSON.parse(raw) as { advisoryCouncil?: Record<string, unknown> };
      expect(parsed.advisoryCouncil, `${locale} missing advisoryCouncil`).toBeTruthy();
      const serialized = JSON.stringify(parsed.advisoryCouncil);
      expect(serialized).not.toMatch(/副脑|副腦/);
      expect(serialized).not.toMatch(/opc2\.|aidesk\.(to|com\.cn|net\.cn)|aikvm\.net|imcodes\.cn|im\.codes/i);
      return flatten(parsed.advisoryCouncil!);
    };
    const expected = readBlock('en');
    for (const locale of locales.slice(1)) {
      expect(readBlock(locale), `${locale} advisoryCouncil key mismatch`).toEqual(expected);
    }
  });

  it('displays tri-state Background Drift Check switch with explicit default source badge and persists selection', async () => {
    mockFetchConfig.mockResolvedValueOnce({
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      maxAdvisors: 5,
      config: {
        templateId: 'lightweight_1',
        slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger' }],
        defaultVisibility: 'blind',
        timeoutSec: 75,
        driftWatchdogMode: 'auto',
        effectiveDriftWatchdog: { enabled: false, source: 'personal_default_off' },
        updatedAt: 1000,
      },
    });
    mockApplyConfig.mockResolvedValueOnce({
      ok: true,
      config: {
        templateId: 'lightweight_1',
        slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger' }],
        defaultVisibility: 'blind',
        timeoutSec: 75,
        driftWatchdogMode: 'on',
        effectiveDriftWatchdog: { enabled: true, source: 'explicit_on' },
        updatedAt: 2000,
      },
    });

    const { getByTestId } = render(
      <AdvisoryCouncilSettingsSection
        serverId="srv_1"
        sessionName="deck_app_brain"
        isMainSession
      />,
    );

    await waitFor(() => {
      expect(getByTestId('advisory-council-drift-source-badge').textContent).toBe(
        'advisoryCouncil.driftWatchdog.sources.personal_default_off',
      );
    });
    expect(getByTestId('advisory-council-drift-mode-auto').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(getByTestId('advisory-council-drift-mode-on'));
    expect(getByTestId('advisory-council-drift-mode-on').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(getByTestId('advisory-council-save-btn'));

    await waitFor(() => {
      expect(mockApplyConfig).toHaveBeenCalledWith(
        'srv_1',
        expect.objectContaining({
          sessionName: 'deck_app_brain',
          driftWatchdogMode: 'on',
        }),
        undefined,
      );
    });
    await waitFor(() => {
      expect(getByTestId('advisory-council-drift-source-badge').textContent).toBe(
        'advisoryCouncil.driftWatchdog.sources.explicit_on',
      );
    });
  });
});
