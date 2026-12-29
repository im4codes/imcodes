/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import {
  buildTransportConfigWithSupervision,
  normalizeSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '../../../shared/supervision-config.js';
import {
  buildSupervisionExecutionCapabilityId,
  DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS,
} from '../../../shared/supervision-execution-pool.js';
import { __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import {
  PREF_KEY_NON_DEV_SUPERVISION_DISABLED,
  PREF_KEY_NON_DEVELOPER_MODE,
} from '../../src/constants/prefs.js';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '../../src/hooks/useNonDeveloperMode.js';

const prefStore = new Map<string, unknown>();
const prefListeners = new Set<(event: { key: string; value: unknown }) => void>();
const patchSessionMock = vi.fn(async () => ({}));
const fetchSupervisorDefaultsMock = vi.fn(async () => null);
const fetchExecutionPoolCatalogMock = vi.fn(async () => []);
const saveSupervisorDefaultsMock = vi.fn(async (value: unknown) => value);
const autoResolveSessionSupervisionMock = vi.fn(async () => ({ supervision: null }));
const patchSessionSupervisionMock = vi.fn(async () => ({
  supervision: normalizeSessionSupervisionSnapshot({ mode: SUPERVISION_MODE.SUPERVISED_AUDIT }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.mode) return `mode:${String(params.mode)}`;
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
  }),
}));

vi.mock('../../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/api.js')>('../../src/api.js');
  return {
    ...actual,
    patchSession: (...args: unknown[]) => patchSessionMock(...args),
    patchSubSession: vi.fn(async () => ({})),
    fetchSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
    fetchSessionSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
    fetchSessionSupervisorDefaultsState: async (...args: unknown[]) => {
      const defaults = await fetchSupervisorDefaultsMock(...args);
      return {
        defaults,
        accountDefaults: defaults,
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: defaults ? 'account' : 'none',
        canEditAccountDefaults: true,
      };
    },
    fetchSessionSupervisorExecutionPoolCatalog: (...args: unknown[]) => fetchExecutionPoolCatalogMock(...args),
    saveSessionSupervisorDefaults: (_s: string, _n: string, value: unknown) => saveSupervisorDefaultsMock(value),
    saveSessionSupervisorDefaultsState: async (_s: string, _n: string, value: unknown) => ({
      defaults: await saveSupervisorDefaultsMock(value),
      accountDefaults: value,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    }),
    saveSupervisorDefaults: (...args: unknown[]) => saveSupervisorDefaultsMock(...args),
    switchExecutionPoolModels: vi.fn(async () => ({})),
    getUserPref: (key: string) => Promise.resolve(prefStore.has(key) ? prefStore.get(key) : null),
    saveUserPref: async (key: string, value: unknown) => {
      prefStore.set(key, value);
      for (const listener of prefListeners) listener({ key, value });
    },
    onUserPrefChanged: (listener: (event: { key: string; value: unknown }) => void) => {
      prefListeners.add(listener);
      return () => prefListeners.delete(listener);
    },
    autoResolveSessionSupervision: (...args: unknown[]) => autoResolveSessionSupervisionMock(...args),
    patchSessionSupervision: (...args: unknown[]) => patchSessionSupervisionMock(...args),
    fetchSessionIdentityProfile: vi.fn(async () => null),
    saveSessionIdentityProfile: vi.fn(async (input: Record<string, unknown>) => input),
    clearSessionIdentityProfile: vi.fn(async () => true),
    deleteAttachment: vi.fn(async () => undefined),
  };
});

import { SessionSettingsDialog } from '../../src/components/SessionSettingsDialog.js';
import { SessionControls } from '../../src/components/SessionControls.js';

const POOL_CONFIG = {
  capabilityId: buildSupervisionExecutionCapabilityId({
    agentType: 'claude-code-sdk',
    providerFamily: 'anthropic',
    runtimeType: 'transport',
    model: 'claude-sonnet-4-6',
  }),
  agentType: 'claude-code-sdk',
  providerFamily: 'anthropic',
  runtimeType: 'transport' as const,
  model: 'claude-sonnet-4-6',
};

const POOL_DEFAULTS = {
  executionPools: {
    state: 'configured' as const,
    primaryDevelopmentPool: {
      configs: [POOL_CONFIG],
      controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
    },
    economyTaskPool: {
      configs: [],
      controls: { ...DEFAULT_SUPERVISION_EXECUTION_POOL_CONTROLS },
    },
  },
};

describe('Audit mode default-ON and persisted explicit OFF preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetPrefCacheForTests();
    prefStore.clear();
    prefListeners.clear();
    localStorage.clear();
    fetchSupervisorDefaultsMock.mockResolvedValue(POOL_DEFAULTS);
  });

  afterEach(() => {
    cleanup();
  });

  it('saves default-ON supervised_audit (never off) when editing pools on an unconfigured main session', async () => {
    const onSaved = vi.fn();
    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="claude-code-sdk"
        parentSession={null}
        canControlAutomaticSupervision
        transportConfig={null}
        supervisionMode={null}
        surface="supervision"
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => expect(fetchSupervisorDefaultsMock).toHaveBeenCalled());
    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledTimes(1));
    const [, , payload] = patchSessionMock.mock.calls[0] as unknown as [string, string, { transportConfig: { supervision: { mode: string } } }];
    expect(payload.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
  });

  it('preserves persisted explicit mode=off when saving pools without touching the audit switch, and still allows explicit re-enable', async () => {
    const persistedOff = buildTransportConfigWithSupervision(null, {
      mode: SUPERVISION_MODE.OFF,
    });
    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="claude-code-sdk"
        parentSession={null}
        canControlAutomaticSupervision
        transportConfig={persistedOff}
        supervisionMode={null}
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(fetchSupervisorDefaultsMock).toHaveBeenCalled());
    const saveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    fireEvent.click(saveBtn);

    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledTimes(1));
    const [, , payload] = patchSessionMock.mock.calls[0] as unknown as [string, string, { transportConfig: { supervision: { mode: string } } }];
    expect(payload.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.OFF);

    cleanup();
    patchSessionMock.mockClear();

    render(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_proj_brain"
        label="Brain"
        description=""
        cwd="/proj"
        type="claude-code-sdk"
        parentSession={null}
        canControlAutomaticSupervision
        transportConfig={persistedOff}
        supervisionMode={null}
        openIntent={{ surface: 'supervision', supervisionMode: SUPERVISION_MODE.SUPERVISED_AUDIT }}
        surface="supervision"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(fetchSupervisorDefaultsMock).toHaveBeenCalled());
    const reSaveBtn = screen.getByRole('button', { name: 'save' }) as HTMLButtonElement;
    await waitFor(() => expect(reSaveBtn.disabled).toBe(false));
    fireEvent.click(reSaveBtn);

    await waitFor(() => expect(patchSessionMock).toHaveBeenCalledTimes(1));
    const [, , rePayload] = patchSessionMock.mock.calls[0] as unknown as [string, string, { transportConfig: { supervision: { mode: string } } }];
    expect(rePayload.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
  });

  it('does not auto-enable over persisted explicit mode=off in Non-Developer Mode even with clean local disabled prefs, while manual re-enable works', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    prefStore.set(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, []);
    const persistedOff = buildTransportConfigWithSupervision(null, {
      mode: SUPERVISION_MODE.OFF,
    });
    const ws = {
      sendSessionCommand: vi.fn(),
      sendSessionMessage: vi.fn(),
      subSessionSetModel: vi.fn(),
      sessionSend: vi.fn(),
      onMessage: () => () => undefined,
    };

    render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          agentType: 'claude-code-sdk',
          runtimeType: 'transport',
          state: 'idle',
          transportConfig: persistedOff,
        } as never}
        quickData={{
          data: { history: [], sessionHistory: {}, commands: ['/review'], phrases: [] },
          loaded: true,
          recordHistory: vi.fn(),
          addCommand: vi.fn(),
          addPhrase: vi.fn(),
        } as never}
        onTransportConfigSaved={vi.fn()}
      />,
    );

    // Wait for prefs to load and confirm auto-enable never overwrites persisted OFF.
    await new Promise((r) => setTimeout(r, 50));
    expect(autoResolveSessionSupervisionMock).not.toHaveBeenCalled();

    // Explicit click on the Non-Dev toggle button still enables supervision cleanly.
    const toggle = screen.getByTestId('nondev-supervision-toggle');
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(
        autoResolveSessionSupervisionMock.mock.calls.length + patchSessionSupervisionMock.mock.calls.length,
      ).toBeGreaterThan(0);
    });
  });

  it('falls back to pool-less patchSessionSupervision when explicit Non-Dev ON receives NO_USABLE_PRESET (422)', async () => {
    prefStore.set(PREF_KEY_NON_DEVELOPER_MODE, NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER);
    prefStore.set(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, ['srv-1::deck_app_brain']);
    fetchSupervisorDefaultsMock.mockResolvedValue(null);
    autoResolveSessionSupervisionMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      error: 'no_usable_preset',
      message: 'No usable model preset was found.',
    });
    const persistedOff = buildTransportConfigWithSupervision(null, {
      mode: SUPERVISION_MODE.OFF,
    });
    const persistedOn = buildTransportConfigWithSupervision(null, {
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      nonDeveloperAutoCollaboration: 'on',
    });
    patchSessionSupervisionMock.mockResolvedValueOnce(persistedOn);
    const onSaved = vi.fn();
    const ws = {
      sendSessionCommand: vi.fn(),
      sendSessionMessage: vi.fn(),
      subSessionSetModel: vi.fn(),
      sessionSend: vi.fn(),
      onMessage: () => () => undefined,
    };

    render(
      <SessionControls
        ws={ws as never}
        connected
        serverId="srv-1"
        activeSession={{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          agentType: 'claude-code-sdk',
          runtimeType: 'transport',
          state: 'idle',
          transportConfig: persistedOff,
        } as never}
        quickData={{
          data: { history: [], sessionHistory: {}, commands: ['/review'], phrases: [] },
          loaded: true,
          recordHistory: vi.fn(),
          addCommand: vi.fn(),
          addPhrase: vi.fn(),
        } as never}
        onTransportConfigSaved={onSaved}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('supervision_off'));
    fireEvent.click(screen.getByTestId('nondev-supervision-toggle'));

    await waitFor(() => {
      expect(autoResolveSessionSupervisionMock).toHaveBeenCalledWith('srv-1', 'deck_app_brain');
      expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
        'srv-1',
        'deck_app_brain',
        expect.objectContaining({
          mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
          nonDeveloperAutoCollaboration: 'on',
        }),
      );
      expect(screen.getByTestId('nondev-supervision-toggle').textContent).toContain('supervision_on');
    });
  });
});
