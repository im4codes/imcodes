/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_AVAILABILITY_MSG, AGENT_INSTALL_STAGE, AGENT_INSTALL_STATUS } from '@shared/agent-availability.js';
import { MSG_DAEMON_OFFLINE, MSG_DAEMON_ONLINE } from '@shared/ack-protocol.js';
import { AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { CC_PRESET_MSG, CUSTOM_PROVIDER_SDK_AGENT_TYPES } from '@shared/cc-presets.js';
import { ApiError } from '../src/api.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';
import type { UseQuickDataResult } from '../src/components/QuickInputPanel.js';

const mockApi = vi.hoisted(() => ({
  patchSession: vi.fn(),
  patchSubSession: vi.fn(),
  saveAgyModelPreference: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, unknown>) => (opts ? `${k}:${JSON.stringify(opts)}` : k),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    patchSession: mockApi.patchSession,
    patchSubSession: mockApi.patchSubSession,
  };
});

vi.mock('../src/agy-model-preference.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agy-model-preference.js')>();
  return {
    ...actual,
    saveAgyModelPreference: mockApi.saveAgyModelPreference,
  };
});

import { SessionControls } from '../src/components/SessionControls.js';
import { QuickSdkModelMenu } from '../src/components/QuickSdkModelMenu.js';
import {
  filterQuickSdkGroupsByok,
  findQuickSdkCatalogChoice,
  getQuickSwitchableSdkGroups,
  isQuickSdkSwitchAllowed,
  pickFirstSelectableQuickSdk,
  resolveCrossSdkModels,
  resolveEffectiveCrossSdkPreset,
  supportsQuickModelTrigger,
} from '../src/components/quick-sdk-model.js';
import {
  __clearTransportModelCacheForTests,
  writeCachedTransportModels,
} from '../src/hooks/useTransportModels.js';

const quickData: UseQuickDataResult = {
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
};

function makeWs() {
  const listeners = new Set<(msg: unknown) => void>();
  return {
    connected: true,
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    subSessionSetModel: vi.fn(),
    detectAgents: vi.fn(),
    installAgent: vi.fn(),
    send: vi.fn(),
    sendInput: vi.fn(),
    onMessage: vi.fn((cb: (msg: unknown) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    }),
    emitMessage: (msg: unknown) => {
      for (const cb of listeners) cb(msg);
    },
  } as any;
}

function renderSessionControls(
  sessionOverrides: Record<string, unknown> = {},
  propOverrides: Record<string, unknown> = {},
) {
  const ws = (propOverrides.ws as ReturnType<typeof makeWs> | undefined) ?? makeWs();
  const onSessionSaved = vi.fn();
  const onAfterAction = vi.fn();
  const makeProps = (sOv = sessionOverrides, pOv = propOverrides) => ({
    ws,
    connected: ws.connected,
    activeSession: {
      name: 'deck_app_brain',
      project: 'app',
      role: 'brain',
      state: 'idle',
      projectDir: '/work/app',
      agentType: 'claude-code',
      modelDisplay: 'sonnet',
      ...sOv,
    } as never,
    quickData,
    serverId: 'srv1',
    sessions: [],
    subSessions: [],
    onSend: vi.fn(),
    onAfterAction,
    onSessionSaved,
    ...pOv,
  });
  const view = render(<SessionControls {...makeProps()} />);
  return { ...view, ws, onSessionSaved, onAfterAction, makeProps };
}

beforeEach(() => {
  __clearTransportModelCacheForTests();
  mockApi.patchSession.mockResolvedValue({ ok: true });
  mockApi.patchSubSession.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('quick-sdk-model helpers', () => {
  it('enforces eligibility for incognito, shared permissions, and non-switchable runtimes', () => {
    const baseSession = {
      name: 'deck_app_brain',
      project: 'app',
      role: 'brain',
      state: 'idle',
      projectDir: '/work/app',
      agentType: 'claude-code',
    } as never;

    expect(isQuickSdkSwitchAllowed({
      activeSession: baseSession,
      serverId: 'srv1',
      activeSessionIncognito: false,
      canSharedSessionSend: true,
      modelSwitchDisabled: false,
    })).toBe(true);

    expect(isQuickSdkSwitchAllowed({
      activeSession: baseSession,
      serverId: 'srv1',
      activeSessionIncognito: true,
      canSharedSessionSend: true,
      modelSwitchDisabled: false,
    })).toBe(false);

    expect(isQuickSdkSwitchAllowed({
      activeSession: baseSession,
      serverId: null,
      activeSessionIncognito: false,
      canSharedSessionSend: true,
      modelSwitchDisabled: false,
    })).toBe(false);

    expect(isQuickSdkSwitchAllowed({
      activeSession: baseSession,
      serverId: 'srv1',
      activeSessionIncognito: false,
      canSharedSessionSend: false,
      modelSwitchDisabled: false,
    })).toBe(false);

    for (const blocked of ['shell', 'script', 'openclaw']) {
      expect(isQuickSdkSwitchAllowed({
        activeSession: { ...baseSession, agentType: blocked } as never,
        serverId: 'srv1',
        activeSessionIncognito: false,
        canSharedSessionSend: true,
        modelSwitchDisabled: false,
      })).toBe(false);
      expect(supportsQuickModelTrigger(blocked, false)).toBe(false);
    }

    expect(supportsQuickModelTrigger('opencode', true)).toBe(true);
    expect(supportsQuickModelTrigger('qoder-sdk', true)).toBe(true);
  });

  it('offers only Transport SDKs as cross-SDK destinations and hides all 3 CLI modes even on existing CLI sessions', () => {
    // From any active CLI session: CLI process targets never appear in switchable groups, while catalog lookup still resolves metadata.
    for (const activeCli of ['claude-code', 'codex', 'opencode']) {
      const cliGroups = getQuickSwitchableSdkGroups(activeCli);
      const cliIds = cliGroups.flatMap((g) => g.items.map((item) => item.id));
      expect(cliIds).toContain('claude-code-sdk');
      expect(cliIds).toContain('codex-sdk');
      expect(cliIds).not.toContain('claude-code');
      expect(cliIds).not.toContain('codex');
      expect(cliIds).not.toContain('opencode');
      expect(cliIds).not.toContain('shell');
      expect(cliIds).not.toContain('openclaw');
      expect(findQuickSdkCatalogChoice(activeCli)?.id).toBe(activeCli);
    }

    // From Transport SDK claude-code-sdk: no CLI targets appear at all.
    const sdkGroups = getQuickSwitchableSdkGroups('claude-code-sdk');
    const sdkIds = sdkGroups.flatMap((g) => g.items.map((item) => item.id));
    expect(sdkIds).toContain('claude-code-sdk');
    expect(sdkIds).toContain('codex-sdk');
    expect(sdkIds).not.toContain('claude-code');
    expect(sdkIds).not.toContain('codex');
    expect(sdkIds).not.toContain('opencode');

    expect(resolveEffectiveCrossSdkPreset('claude-code', 'claude-code-sdk', 'glm')).toBe('glm');
    expect(resolveEffectiveCrossSdkPreset('claude-code', 'codex-sdk', 'glm')).toBeNull();
    expect(resolveEffectiveCrossSdkPreset('codex', 'codex-sdk', 'custom')).toBe('custom');

    const codexCatalog = resolveCrossSdkModels({ sdk: 'codex-sdk', sessionName: 'deck_app_brain', cachedCatalog: null });
    expect(codexCatalog.models.length).toBeGreaterThan(0);
    expect(codexCatalog.defaultModel).toBeTruthy();

    const opencodeCatalog = resolveCrossSdkModels({ sdk: 'opencode-sdk', sessionName: 'deck_app_brain', cachedCatalog: null });
    expect(opencodeCatalog.models).toEqual([]);
    expect(opencodeCatalog.defaultModel).toBeNull();
  });

  it('filters SDK groups strictly to BYOK-capable SDKs and picks first selectable SDK', () => {
    const allGroups = getQuickSwitchableSdkGroups('agy-sdk');
    const byokGroups = filterQuickSdkGroupsByok(allGroups);
    const byokIds = byokGroups.flatMap((g) => g.items.map((i) => i.id));

    // Every item in byokGroups must belong to CUSTOM_PROVIDER_SDK_AGENT_TYPES
    for (const id of byokIds) {
      expect(CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(id)).toBe(true);
    }
    expect(byokIds).toContain('claude-code-sdk');
    expect(byokIds).toContain('codex-sdk');
    expect(byokIds).not.toContain('agy-sdk');
    expect(byokIds).not.toContain('copilot-sdk');
    expect(byokIds).not.toContain('cursor-headless');

    // pickFirstSelectableQuickSdk prioritizes confirmed installed (installed: true) over unknown (undefined)
    // and unknown over uninstalled (installed: false)
    // Leading candidate: false, next candidate: undefined (unknown), later candidate: true
    const prioritized = pickFirstSelectableQuickSdk(byokGroups, 'agy-sdk', {
      [byokIds[0]]: { installed: false },
      // byokIds[1] omitted -> unknown
      [byokIds[2]]: { installed: true },
    } as any);
    expect(prioritized).toBe(byokIds[2]);

    // When no confirmed installed item exists, falls back to first unknown
    const fallbackUnknown = pickFirstSelectableQuickSdk(byokGroups, 'agy-sdk', {
      [byokIds[0]]: { installed: false },
      // byokIds[1] is unknown
      [byokIds[2]]: { installed: false },
    } as any);
    expect(fallbackUnknown).toBe(byokIds[1]);

    // Falls back to first item when all marked uninstalled
    const allUninstalledMap = Object.fromEntries(byokIds.map((id) => [id, { installed: false }]));
    const fallbackAllUninstalled = pickFirstSelectableQuickSdk(byokGroups, 'agy-sdk', allUninstalledMap as any);
    expect(fallbackAllUninstalled).toBe(byokIds[0]);

    // With no probe at all, falls back to first item
    expect(pickFirstSelectableQuickSdk(byokGroups, 'agy-sdk', null)).toBe(byokIds[0]);
  });
});

describe('QuickSdkModelMenu inside SessionControls', () => {
  it('opens two-column menu without eager multi-SDK model fetches and keeps same-SDK zero-restart path', () => {
    const { container, ws } = renderSessionControls();

    // Closed: zero transport.list_models requests on initial render.
    const initialModelQueries = ws.send.mock.calls.filter(
      (c: unknown[]) => JSON.stringify(c[0]).includes('list_models'),
    );
    expect(initialModelQueries).toHaveLength(0);

    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger);

    const split = document.body.querySelector('[data-testid="quick-sdk-model-split"]');
    expect(split).not.toBeNull();
    expect(split?.getAttribute('data-preview-sdk')).toBe('claude-code');

    // All 3 CLI process choices stay hidden as interactive SDK buttons even when starting from CLI claude-code.
    expect(document.body.querySelector('[data-sdk-id="claude-code"]')).toBeNull();
    expect(document.body.querySelector('[data-sdk-id="codex"]')).toBeNull();
    expect(document.body.querySelector('[data-sdk-id="opencode"]')).toBeNull();
    // Right-hand header still displays the active CLI session's translated label.
    expect(document.body.querySelector('.quick-sdk-model-models .quick-sdk-col-title')?.textContent).toBe('session.agentType.claude_code_cli');

    // Same-SDK open does NOT fan out transport.list_models calls across other SDKs.
    const modelQueries = ws.send.mock.calls.filter(
      (c: unknown[]) => JSON.stringify(c[0]).includes('list_models'),
    );
    expect(modelQueries).toHaveLength(0);

    // Selecting a model inside current SDK uses zero-restart command and never calls patchSession.
    const modelButtons = Array.from(document.body.querySelectorAll('.quick-sdk-model-item')) as HTMLButtonElement[];
    const haikuBtn = modelButtons.find((b) => b.textContent?.includes('Haiku'));
    expect(haikuBtn).toBeDefined();
    fireEvent.click(haikuBtn!);

    expect(mockApi.patchSession).not.toHaveBeenCalled();
    expect(mockApi.patchSubSession).not.toHaveBeenCalled();
    const sentPayloads = [
      ...ws.sendSessionCommand.mock.calls,
      ...ws.sendSessionCommandUrgent.mock.calls,
      ...ws.send.mock.calls,
    ].map((c) => JSON.stringify(c));
    expect(sentPayloads.some((p) => p.includes('/model haiku'))).toBe(true);
  });

  it('lazily queries selected cross-SDK models, clears incompatible ccPreset, and keeps compatible ccPreset', async () => {
    const { container, ws, onSessionSaved, onAfterAction } = renderSessionControls({
      agentType: 'claude-code',
      ccPreset: 'glm',
    });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    // Compatible switch: claude-code -> claude-code-sdk preserves ccPreset on query and onSessionSaved.
    const claudeSdkBtn = document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement;
    expect(claudeSdkBtn).not.toBeNull();
    fireEvent.click(claudeSdkBtn);

    await waitFor(() => {
      const listCalls = ws.send.mock.calls
        .map((c: unknown[]) => c[0] as Record<string, unknown>)
        .filter((m) => m && m.type === TRANSPORT_MSG.LIST_MODELS && m.agentType === 'claude-code-sdk');
      expect(listCalls).toHaveLength(1);
      expect(listCalls[0].ccPreset).toBe('glm');
    });

    // Switch preview to incompatible codex-sdk -> query has NO ccPreset, and optimistic save clears ccPreset: null.
    const codexBtn = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement;
    expect(codexBtn).not.toBeNull();
    fireEvent.click(codexBtn);

    await waitFor(() => {
      const listCalls = ws.send.mock.calls
        .map((c: unknown[]) => c[0] as Record<string, unknown>)
        .filter((m) => m && m.type === TRANSPORT_MSG.LIST_MODELS && m.agentType === 'codex-sdk');
      expect(listCalls).toHaveLength(1);
      expect(listCalls[0].ccPreset).toBeUndefined();
    });

    const codexModelBtn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement;
    expect(codexModelBtn).not.toBeNull();
    const chosenModel = codexModelBtn.getAttribute('data-cross-model-id');
    expect(chosenModel).toBeTruthy();

    fireEvent.click(codexModelBtn);

    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledWith('srv1', 'deck_app_brain', {
        agentType: 'codex-sdk',
        requestedModel: chosenModel,
        activeModel: null,
        ccPreset: null,
      });
    });

    expect(mockApi.patchSubSession).not.toHaveBeenCalled();
    expect(onSessionSaved).toHaveBeenCalledWith({
      type: 'codex-sdk',
      requestedModel: chosenModel,
      activeModel: null,
      modelDisplay: null,
      ccPreset: null,
    });
    expect(onAfterAction).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull();
  });

  it('prevents cross-SDK stale state and preset cache poisoning when switching previews', async () => {
    // 1. Seed unscoped preset cache; non-preset preview of claude-code-sdk must NEVER see it.
    writeCachedTransportModels('other-sess\0claude-code-sdk\0glm', 'claude-code-sdk', {
      models: [{ id: 'glm-poison-model' }],
      defaultModel: 'glm-poison-model',
    });

    const { container, ws } = renderSessionControls({ agentType: 'codex-sdk', modelDisplay: 'gpt-6-sol' });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    expect(document.body.textContent).not.toContain('glm-poison-model');

    // 2. Deliver live models for grok-sdk (A), then immediately switch preview to opencode-sdk (B) before B answers.
    fireEvent.click(document.body.querySelector('[data-sdk-id="grok-sdk"]') as HTMLButtonElement);
    await waitFor(() => {
      const grokReq = ws.send.mock.calls
        .map((c: unknown[]) => c[0] as Record<string, unknown>)
        .find((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'grok-sdk');
      expect(grokReq).toBeDefined();
    });
    const grokReq = ws.send.mock.calls
      .map((c: unknown[]) => c[0] as Record<string, unknown>)
      .find((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'grok-sdk')!;
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      agentType: 'grok-sdk',
      requestId: grokReq.requestId,
      models: [{ id: 'grok-live-alpha' }],
      defaultModel: 'grok-live-alpha',
    });
    await waitFor(() => {
      expect(document.body.querySelector('[data-cross-model-id="grok-live-alpha"]')).not.toBeNull();
    });

    // Switch to opencode-sdk (no reply yet): grok-live-alpha and its default MUST disappear synchronously.
    fireEvent.click(document.body.querySelector('[data-sdk-id="opencode-sdk"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-cross-model-id="grok-live-alpha"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="quick-sdk-default-switch"]')?.textContent).not.toContain('grok-live-alpha');

    // A late grok-sdk broadcast while previewing opencode-sdk must be ignored.
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      agentType: 'grok-sdk',
      models: [{ id: 'grok-late-stale' }],
      defaultModel: 'grok-late-stale',
    });
    expect(document.body.querySelector('[data-cross-model-id="grok-late-stale"]')).toBeNull();
  });

  it('closes open menu and blocks model dispatch when disconnected or shared role becomes read-only viewer', async () => {
    const { container, ws, rerender, makeProps } = renderSessionControls();
    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).not.toBeNull();

    // Transition to read-only viewer while menu is open: closes portal and disables trigger.
    rerender(
      <SessionControls
        {...makeProps({
          sharedState: { targetKind: 'main', effectiveRole: 'viewer', status: 'active' },
        })}
      />,
    );
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull();
      expect(document.body.querySelectorAll('.menu-dropdown-models .menu-item')).toHaveLength(0);
      expect(trigger.disabled).toBe(true);
    });

    // Reopen as owner, then disconnect socket while open.
    rerender(<SessionControls {...makeProps()} />);
    fireEvent.click(trigger);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).not.toBeNull();

    ws.connected = false;
    rerender(<SessionControls {...makeProps({}, { connected: false })} />);
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull();
      expect(document.body.querySelectorAll('.menu-dropdown-models .menu-item')).toHaveLength(0);
      expect(trigger.disabled).toBe(true);
    });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(ws.sendSessionCommandUrgent).not.toHaveBeenCalled();
    expect(mockApi.patchSession).not.toHaveBeenCalled();
  });

  it('guards against duplicate clicks while switching and recovers cleanly on error', async () => {
    let rejectSwitch!: (err: Error) => void;
    mockApi.patchSession.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectSwitch = reject; }),
    );

    const { container } = renderSessionControls();
    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const defaultBtn = document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement;
    expect(defaultBtn).not.toBeNull();
    fireEvent.click(defaultBtn);
    fireEvent.click(defaultBtn);

    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledTimes(1);
      expect(trigger.disabled).toBe(true);
      expect(trigger.textContent).toContain('session.quickSwitch.switching');
    });

    rejectSwitch(new Error('boom'));

    await waitFor(() => {
      expect(trigger.disabled).toBe(false);
      expect(container.textContent).toContain('session.quickSwitch.switchFailed');
    });
  });

  it('routes sub-sessions via patchSubSession and persists AGY model preference', async () => {
    const { container, onSessionSaved } = renderSessionControls(
      { name: 'deck_sub_worker1', role: 'w1', agentType: 'claude-code-sdk', ccPreset: 'minimax' },
      { subSessionId: 'sub_worker_1' },
    );

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector(`[data-sdk-id="${AGY_SDK_PROVIDER_ID}"]`) as HTMLButtonElement);

    const agyModelBtn = document.body.querySelector(`[data-cross-model-id="${AGY_DEFAULT_MODEL_ID}"]`) as HTMLButtonElement
      ?? document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement;
    fireEvent.click(agyModelBtn);

    await waitFor(() => {
      expect(mockApi.patchSubSession).toHaveBeenCalledWith('srv1', 'sub_worker_1', {
        type: AGY_SDK_PROVIDER_ID,
        requestedModel: AGY_DEFAULT_MODEL_ID,
        activeModel: null,
        ccPresetId: null,
      });
    });
    expect(mockApi.saveAgyModelPreference).toHaveBeenCalledWith(AGY_DEFAULT_MODEL_ID, 'deck_sub_worker1');
    expect(onSessionSaved).toHaveBeenCalledWith(expect.objectContaining({
      type: AGY_SDK_PROVIDER_ID,
      requestedModel: AGY_DEFAULT_MODEL_ID,
      ccPreset: null,
    }));
  });

  it('keeps single-column fallback for incognito and missing serverId, supports opencode switch-out, and hides blocked runtimes', async () => {
    // 1. opencode renders trigger & default cross-switch works
    const opencodeView = renderSessionControls({ agentType: 'opencode', modelDisplay: null });
    const ocTrigger = opencodeView.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    expect(ocTrigger).not.toBeNull();
    fireEvent.click(ocTrigger);
    fireEvent.click(document.body.querySelector('[data-sdk-id="qoder-sdk"]') as HTMLButtonElement);
    const defaultBtn = document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement;
    expect(defaultBtn).not.toBeNull();
    fireEvent.click(defaultBtn);
    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledWith('srv1', 'deck_app_brain', {
        agentType: 'qoder-sdk',
        requestedModel: null,
        activeModel: null,
        ccPreset: null,
      });
    });
    cleanup();
    vi.clearAllMocks();

    // 2. Incognito preserves single-column same-SDK switching (no cross-SDK split)
    const incogView = renderSessionControls({ incognito: true });
    fireEvent.click(incogView.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull();
    const incogItems = Array.from(document.body.querySelectorAll('.menu-dropdown-models .menu-item')) as HTMLButtonElement[];
    expect(incogItems.length).toBeGreaterThan(0);
    fireEvent.click(incogItems.find((b) => b.textContent?.includes('Haiku'))!);
    expect(incogView.ws.sendSessionCommandUrgent).toHaveBeenCalled();
    expect(mockApi.patchSession).not.toHaveBeenCalled();
    cleanup();
    vi.clearAllMocks();

    // 3. Missing serverId preserves single-column same-SDK switching
    const noSrvView = renderSessionControls({}, { serverId: null });
    fireEvent.click(noSrvView.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull();
    const noSrvItems = Array.from(document.body.querySelectorAll('.menu-dropdown-models .menu-item')) as HTMLButtonElement[];
    expect(noSrvItems.length).toBeGreaterThan(0);
    fireEvent.click(noSrvItems.find((b) => b.textContent?.includes('Haiku'))!);
    expect(noSrvView.ws.sendSessionCommandUrgent).toHaveBeenCalled();
    cleanup();

    // 4. shell / script / openclaw hide trigger completely
    for (const agentType of ['shell', 'script', 'openclaw']) {
      const view = renderSessionControls({ agentType });
      expect(view.container.querySelector('[data-testid="session-model-trigger"]')).toBeNull();
      cleanup();
    }
  });

  it('sends requestedModel: null on cold preserved-preset default switch until live preset models arrive', async () => {
    expect(resolveCrossSdkModels({
      sdk: 'claude-code-sdk',
      sessionName: 'deck_app_brain',
      ccPreset: 'glm',
      targetScope: 'srv-a',
    })).toEqual({ models: [], defaultModel: null, loading: false });

    expect(resolveCrossSdkModels({
      sdk: 'codex-sdk',
      sessionName: 'deck_app_brain',
      ccPreset: 'custom',
      targetScope: 'srv-a',
    })).toEqual({ models: [], defaultModel: null, loading: false });

    const { container, ws, onSessionSaved } = renderSessionControls({
      agentType: 'claude-code',
      ccPreset: 'glm',
    });
    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    // Preview compatible claude-code-sdk on cold cache: no first-party models (fable/sonnet/etc.), only default switch.
    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    expect(document.body.querySelectorAll('[data-cross-model-id]')).toHaveLength(0);
    const defaultBtn = document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement;
    expect(defaultBtn).not.toBeNull();
    expect(defaultBtn.querySelector('.quick-sdk-default-tag')).toBeNull();

    // First click on default before live preset models arrive sends requestedModel: null so daemon uses preset default.
    fireEvent.click(defaultBtn);
    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledWith('srv1', 'deck_app_brain', {
        agentType: 'claude-code-sdk',
        requestedModel: null,
        activeModel: null,
        ccPreset: 'glm',
      });
    });
    expect(onSessionSaved).toHaveBeenCalledWith(expect.objectContaining({
      type: 'claude-code-sdk',
      requestedModel: null,
      ccPreset: 'glm',
    }));

    vi.clearAllMocks();
    mockApi.patchSession.mockResolvedValue({ ok: true });

    // Reopen, preview claude-code-sdk, deliver live preset-exclusive models, then select one.
    fireEvent.click(trigger);
    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    await waitFor(() => {
      const req = ws.send.mock.calls
        .map((c: unknown[]) => c[0] as Record<string, unknown>)
        .find((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'claude-code-sdk' && m?.ccPreset === 'glm');
      expect(req).toBeDefined();
    });
    const req = ws.send.mock.calls
      .map((c: unknown[]) => c[0] as Record<string, unknown>)
      .find((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'claude-code-sdk' && m?.ccPreset === 'glm')!;
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      agentType: 'claude-code-sdk',
      ccPreset: 'glm',
      requestId: req.requestId,
      models: [{ id: 'glm-4.5' }, { id: 'glm-4.5-air' }],
      defaultModel: 'glm-4.5',
    });

    await waitFor(() => {
      expect(document.body.querySelector('[data-cross-model-id="glm-4.5-air"]')).not.toBeNull();
    });
    expect(document.body.querySelector('[data-testid="quick-sdk-default-switch"]')?.textContent).toContain('glm-4.5');

    fireEvent.click(document.body.querySelector('[data-cross-model-id="glm-4.5-air"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledWith('srv1', 'deck_app_brain', {
        agentType: 'claude-code-sdk',
        requestedModel: 'glm-4.5-air',
        activeModel: null,
        ccPreset: 'glm',
      });
    });
  });

  it('grays out and disables uninstalled non-current SDKs while keeping currentSdk and installed SDKs active', async () => {
    const { container, ws } = renderSessionControls({ agentType: 'claude-code' });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    // Before availability arrives, SDKs optimistically remain interactive (no false graying).
    const codexBefore = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement;
    expect(codexBefore.disabled).toBe(false);
    expect(codexBefore.classList.contains('is-unavailable')).toBe(false);
    expect(ws.detectAgents).toHaveBeenCalledWith(false);

    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        'claude-code': { installed: false, reason: 'binary missing' },
        'codex-sdk': { installed: false, reason: 'codex CLI not found' },
        'opencode-sdk': { installed: true },
      },
    });

    await waitFor(() => {
      const codexBtn = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement;
      expect(codexBtn.disabled).toBe(true);
      expect(codexBtn.getAttribute('aria-disabled')).toBe('true');
      expect(codexBtn.classList.contains('is-unavailable')).toBe(true);
      expect(codexBtn.title).toContain('new_session.agent_not_installed_hint');
      expect(codexBtn.title).toContain('codex CLI not found');
    });

    // Clicking disabled uninstalled SDK must not change preview.
    const codexBtn = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement;
    fireEvent.click(codexBtn);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-sdk')).toBe('claude-code');

    // Active CLI session keeps same-SDK preview & model header even if availability reported false, without rendering a CLI SDK button.
    expect(document.body.querySelector('[data-sdk-id="claude-code"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-sdk')).toBe('claude-code');
    expect(document.body.querySelector('.quick-sdk-model-models .quick-sdk-col-title')?.textContent).toBe('session.agentType.claude_code_cli');
    expect(Array.from(document.body.querySelectorAll('.quick-sdk-model-item')).length).toBeGreaterThan(0);

    // Installed SDK switches preview normally.
    const opencodeBtn = document.body.querySelector('[data-sdk-id="opencode-sdk"]') as HTMLButtonElement;
    expect(opencodeBtn.disabled).toBe(false);
    expect(opencodeBtn.classList.contains('is-unavailable')).toBe(false);
    fireEvent.click(opencodeBtn);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-sdk')).toBe('opencode-sdk');
  });

  it('supports CC Preset selection, clearing back to Default, preset-defined models, and manage trigger inside QuickSdkModelMenu', async () => {
    const onOpenCcPresetManager = vi.fn();
    const { container, ws, onSessionSaved } = renderSessionControls(
      { agentType: 'claude-code-sdk', ccPreset: 'MiniMax', requestedModel: 'MiniMax-M2.7' },
      { onOpenCcPresetManager },
    );

    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    // Untagged stale list response must be ignored while listReq is active
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      presets: [{ name: 'StaleWrong', env: {} }],
    });
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-select"] option[value="StaleWrong"]')).toBeNull();

    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        {
          name: 'MiniMax',
          authType: 'anthropic',
          env: { ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic', ANTHROPIC_MODEL: 'MiniMax-M2.7' },
          availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-Text-01' }],
          defaultModel: 'MiniMax-M2.7',
        },
        {
          name: 'OpenAI-Custom',
          authType: 'openai',
          env: { OPENAI_BASE_URL: 'https://api.example.com/v1', OPENAI_MODEL: 'gpt-custom-1' },
          availableModels: [{ id: 'gpt-custom-1' }, { id: 'gpt-custom-2' }],
          defaultModel: 'gpt-custom-1',
        },
      ],
    });

    await waitFor(() => {
      const select = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement;
      expect(select).not.toBeNull();
      expect(select.value).toBe('MiniMax');
    });

    // Preset-capable opencode-sdk shows preset selector bar.
    fireEvent.click(document.body.querySelector('[data-sdk-id="opencode-sdk"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-bar"]')).not.toBeNull();

    // Non-preset SDK hides preset selector bar.
    fireEvent.click(document.body.querySelector('[data-sdk-id="copilot-sdk"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-bar"]')).toBeNull();

    // Switching back to preset-capable codex-sdk shows preset selector and picking OpenAI-Custom exposes preset models immediately.
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const presetSelect = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement;
    expect(presetSelect).not.toBeNull();
    fireEvent.change(presetSelect, { target: { value: 'OpenAI-Custom' } });

    await waitFor(() => {
      expect(document.body.querySelector('[data-cross-model-id="gpt-custom-2"]')).not.toBeNull();
    });

    // Switch back to current SDK (claude-code-sdk); the manually chosen OpenAI-Custom preset is preserved until explicitly cleared back to Default ("").
    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    const sameSdkPresetSelect = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement;
    expect(sameSdkPresetSelect.value).toBe('OpenAI-Custom');
    fireEvent.change(sameSdkPresetSelect, { target: { value: '' } });

    const defaultBtn = document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement;
    expect(defaultBtn).not.toBeNull();
    fireEvent.click(defaultBtn);

    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledWith('srv1', 'deck_app_brain', expect.objectContaining({
        agentType: 'claude-code-sdk',
        activeModel: null,
        ccPreset: null,
      }));
    });
    expect(onSessionSaved).toHaveBeenCalledWith(expect.objectContaining({
      type: 'claude-code-sdk',
      ccPreset: null,
    }));

    // Reopen and verify manage button closes menu & triggers onOpenCcPresetManager.
    fireEvent.click(trigger);
    const manageBtn = document.body.querySelector('[data-testid="quick-sdk-manage-presets"]') as HTMLButtonElement;
    expect(manageBtn).not.toBeNull();
    fireEvent.click(manageBtn);
    expect(onOpenCcPresetManager).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull();
  });

  it('hides CC Preset manage button for shared actors or when onOpenCcPresetManager is omitted', () => {
    const view1 = renderSessionControls({ agentType: 'claude-code-sdk' });
    fireEvent.click(view1.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-bar"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="quick-sdk-manage-presets"]')).toBeNull();
    cleanup();

    const view2 = renderSessionControls(
      {
        agentType: 'claude-code-sdk',
        sharedState: { targetKind: 'main', effectiveRole: 'participant', status: 'active' },
      },
      { onOpenCcPresetManager: vi.fn() },
    );
    fireEvent.click(view2.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-bar"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="quick-sdk-manage-presets"]')).toBeNull();
    cleanup();

    // Owner sharing out their own session (outgoing: true) MUST retain preset management access.
    const viewOwnerSharedOut = renderSessionControls(
      {
        agentType: 'claude-code-sdk',
        sharedState: { effectiveRole: 'participant', outgoing: true, status: 'active', users: [] },
      },
      { onOpenCcPresetManager: vi.fn() },
    );
    fireEvent.click(viewOwnerSharedOut.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-manage-presets"]')).not.toBeNull();
  });

  it('snaps preview back to currentSdk and blocks PATCH when delayed availability reports previewed SDK unavailable', async () => {
    const { container, ws } = renderSessionControls({ agentType: 'claude-code' });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    // Before availability RESULT arrives, codex-sdk is optimistically selectable for preview.
    const codexBtn = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement;
    expect(codexBtn.disabled).toBe(false);
    fireEvent.click(codexBtn);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-sdk')).toBe('codex-sdk');

    // Probe arrives reporting codex-sdk is NOT installed.
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        'claude-code': { installed: true },
        'codex-sdk': { installed: false, reason: 'codex CLI not found' },
      },
    });

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-sdk')).toBe('claude-code');
    });
    expect(codexBtn.disabled).toBe(true);
    expect(codexBtn.classList.contains('is-unavailable')).toBe(true);

    // Clicking the right column now executes same-SDK model selection on claude-code, NEVER cross-SDK PATCH to codex-sdk.
    const rightItems = Array.from(document.body.querySelectorAll('.quick-sdk-model-item')) as HTMLButtonElement[];
    expect(rightItems.length).toBeGreaterThan(0);
    fireEvent.click(rightItems[0]);
    expect(mockApi.patchSession).not.toHaveBeenCalled();
    expect(mockApi.patchSubSession).not.toHaveBeenCalled();
  });

  it('keeps previous session state and surfaces warning without calling onSessionSaved when PATCH returns 422', async () => {
    mockApi.patchSubSession.mockRejectedValueOnce(new Error('API 422: Cannot safely forward model "m %TEMP%"'));

    const { container, onSessionSaved, onAfterAction } = renderSessionControls(
      {
        name: 'deck_sub_sub-win-1',
        project: 'proj',
        role: 'w1',
        agentType: 'claude-code',
        state: 'idle',
      },
      { subSessionId: 'sub-win-1' },
    );

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    const codexBtn = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement;
    expect(codexBtn).not.toBeNull();
    fireEvent.click(codexBtn);

    const crossModelBtn = await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(crossModelBtn);

    await waitFor(() => {
      expect(mockApi.patchSubSession).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('Cannot safely forward model');
    });
    expect(onSessionSaved).not.toHaveBeenCalled();
    expect(onAfterAction).not.toHaveBeenCalled();
  });

  it('commits daemon-applied fallback model (m1) over clicked request (m2) and treats 202 pending as non-optimistic', async () => {
    // 1) Daemon applied m1 despite clicking m2 -> UI must save applied m1 + activeModel m1 (never m2 / null)
    mockApi.patchSubSession.mockResolvedValueOnce({
      ok: true,
      applied: {
        agentType: 'codex-sdk',
        ccPreset: null,
        requestedModel: 'm1-fallback',
        activeModel: 'm1-fallback',
        modelDisplay: 'm1-fallback',
        runtimeType: 'transport',
        providerId: 'codex',
        cwd: '/work/proj',
        label: null,
        description: null,
        effort: null,
        transportConfig: null,
        runtimeEpoch: 'epoch-ui-1',
      },
    });
    const view1 = renderSessionControls(
      {
        name: 'deck_sub_sub-ui-1',
        project: 'proj',
        role: 'w1',
        agentType: 'claude-code',
        state: 'idle',
      },
      { subSessionId: 'sub-ui-1' },
    );
    fireEvent.click(view1.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const crossModelBtn1 = await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(crossModelBtn1.getAttribute('data-cross-model-id')).not.toBe('m1-fallback');
    fireEvent.click(crossModelBtn1);

    await waitFor(() => {
      expect(view1.onSessionSaved).toHaveBeenCalledWith({
        type: 'codex-sdk',
        requestedModel: 'm1-fallback',
        activeModel: 'm1-fallback',
        modelDisplay: 'm1-fallback',
        ccPreset: null,
      });
    });
    cleanup();

    // 2) HTTP 202 pending response -> must NOT call onSessionSaved optimistically and surfaces pending warning
    mockApi.patchSubSession.mockResolvedValueOnce({
      ok: false,
      pending: true,
      requestId: 'req-ui-pending',
    });
    const view2 = renderSessionControls(
      {
        name: 'deck_sub_sub-ui-2',
        project: 'proj',
        role: 'w1',
        agentType: 'claude-code',
        state: 'idle',
      },
      { subSessionId: 'sub-ui-2' },
    );
    fireEvent.click(view2.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const crossModelBtn2 = await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(crossModelBtn2);

    await waitFor(() => {
      expect(mockApi.patchSubSession).toHaveBeenCalledTimes(2);
      expect(view2.container.textContent).toContain('session.quickSwitch.switchPending');
    });
    expect(view2.onSessionSaved).not.toHaveBeenCalled();
    expect(view2.onAfterAction).not.toHaveBeenCalled();
    cleanup();

    // 3) Superseded HTTP response ({ ok: false, superseded: true }) -> ignored cleanly without calling onSessionSaved or warning
    mockApi.patchSession.mockResolvedValueOnce({
      ok: false,
      superseded: true,
    });
    const view3 = renderSessionControls({
      name: 'deck_ui3_brain',
      project: 'ui3',
      role: 'brain',
      agentType: 'claude-code',
      state: 'idle',
    });
    fireEvent.click(view3.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const crossModelBtn3 = await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(crossModelBtn3);

    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledTimes(1);
    });
    expect(view3.onSessionSaved).not.toHaveBeenCalled();
    expect(view3.onAfterAction).not.toHaveBeenCalled();
    expect(view3.container.textContent).not.toContain('session.quickSwitch.switchFailed');
    expect(view3.container.textContent).not.toContain('session.quickSwitch.switchPending');
    cleanup();

    // 4) HTTP Promise A remains in-flight while WS sync delivers newer state B (runtimeEpoch: 'ep-B') ->
    // resolving HTTP A with ok=true & applied A (runtimeEpoch: 'ep-A') MUST NOT revert B.
    let resolveDeferredA!: (val: unknown) => void;
    mockApi.patchSubSession.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDeferredA = resolve; }),
    );
    const view4 = renderSessionControls(
      {
        name: 'deck_sub_sub-ui-race',
        project: 'proj',
        role: 'w1',
        agentType: 'claude-code',
        runtimeEpoch: 'ep-0',
        state: 'idle',
      },
      { subSessionId: 'sub-ui-race' },
    );
    fireEvent.click(view4.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const crossModelBtn4 = await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(crossModelBtn4);

    // Simulate WS sync arriving with newer runtimeEpoch B from another device while A is still in-flight
    view4.rerender(
      <SessionControls
        {...view4.makeProps({
          name: 'deck_sub_sub-ui-race',
          project: 'proj',
          role: 'w1',
          agentType: 'qwen',
          ccPreset: 'PresetB',
          requestedModel: 'qwen-b',
          activeModel: 'qwen-b',
          modelDisplay: 'qwen-b',
          runtimeEpoch: 'ep-B',
          state: 'idle',
        })}
      />,
    );

    resolveDeferredA({
      ok: true,
      applied: {
        agentType: 'codex-sdk',
        ccPreset: null,
        requestedModel: 'gpt-a',
        activeModel: 'gpt-a',
        modelDisplay: 'gpt-a',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        cwd: '/work/proj',
        label: null,
        description: null,
        effort: null,
        transportConfig: null,
        runtimeEpoch: 'ep-A',
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(view4.onSessionSaved).not.toHaveBeenCalled();
    expect(view4.onAfterAction).not.toHaveBeenCalled();
    cleanup();

    // 5) Same-runtimeEpoch hot-switch counterexample: A commits (ep-E, agy-sdk, m1), user hot-switches inside SAME ep-E to m2,
    // then delayed HTTP A arrives with ep-E / m1 -> helper & component BOTH reject A and NEVER revert local AGY preference to m1.
    const { captureSessionSwitchBaseline, isSessionSwitchSupersededBySync } = await import('../src/session-state-updates.js');
    const baseSameEpoch = captureSessionSwitchBaseline({
      name: 'deck_same_epoch',
      agentType: 'claude-code',
      runtimeEpoch: 'ep-0',
      requestedModel: null,
      activeModel: null,
      modelDisplay: null,
    });
    const syncedHotM2 = {
      name: 'deck_same_epoch',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeEpoch: 'ep-E',
      requestedModel: 'm2',
      activeModel: 'm2',
      modelDisplay: 'm2',
    };
    const delayedHttpM1 = {
      agentType: AGY_SDK_PROVIDER_ID,
      ccPreset: null,
      requestedModel: 'm1',
      activeModel: 'm1',
      modelDisplay: 'm1',
      runtimeEpoch: 'ep-E',
    };
    expect(isSessionSwitchSupersededBySync(syncedHotM2, baseSameEpoch, delayedHttpM1)).toBe(true);

    mockApi.saveAgyModelPreference.mockClear();
    let resolveDeferredSameEpoch!: (val: unknown) => void;
    mockApi.patchSession.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDeferredSameEpoch = resolve; }),
    );
    const view5 = renderSessionControls({
      name: 'deck_main_same_epoch',
      project: 'main',
      role: 'brain',
      agentType: 'claude-code',
      runtimeEpoch: 'ep-0',
      state: 'idle',
    });
    fireEvent.click(view5.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="agy-sdk"]') as HTMLButtonElement);
    const agyCrossBtn = await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(agyCrossBtn);

    // Hot-switch inside SAME ep-E to m2 arrives before HTTP A resolves
    view5.rerender(
      <SessionControls
        {...view5.makeProps({
          name: 'deck_main_same_epoch',
          project: 'main',
          role: 'brain',
          agentType: AGY_SDK_PROVIDER_ID,
          requestedModel: 'm2',
          activeModel: 'm2',
          modelDisplay: 'm2',
          runtimeEpoch: 'ep-E',
          state: 'idle',
        })}
      />,
    );

    resolveDeferredSameEpoch({
      ok: true,
      applied: {
        ...delayedHttpM1,
        runtimeType: 'transport',
        providerId: AGY_SDK_PROVIDER_ID,
        cwd: '/work/main',
        label: null,
        description: null,
        effort: null,
        transportConfig: null,
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(view5.onSessionSaved).not.toHaveBeenCalled();
    expect(mockApi.saveAgyModelPreference).not.toHaveBeenCalled();
  });

  it('supports BYOK filter checkbox in SDK header, filters selectable SDKs, moves preview from non-BYOK, and resets on close', async () => {
    const { container, ws } = renderSessionControls({
      name: 'deck_agy_brain',
      agentType: AGY_SDK_PROVIDER_ID,
      modelDisplay: 'gemini-2.5-pro',
    });

    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    const split = document.body.querySelector('[data-testid="quick-sdk-model-split"]') as HTMLElement;
    expect(split).not.toBeNull();
    // Initially previews current non-BYOK SDK (agy-sdk)
    expect(split.getAttribute('data-preview-sdk')).toBe(AGY_SDK_PROVIDER_ID);

    // BYOK toggle is rendered and unchecked by default
    const byokCheckbox = document.body.querySelector('[data-testid="quick-sdk-byok-toggle"]') as HTMLInputElement;
    expect(byokCheckbox).not.toBeNull();
    expect(byokCheckbox.checked).toBe(false);

    // Non-BYOK SDKs (e.g. agy-sdk, copilot-sdk) are currently visible
    expect(document.body.querySelector('[data-sdk-id="agy-sdk"]')).not.toBeNull();
    expect(document.body.querySelector('[data-sdk-id="copilot-sdk"]')).not.toBeNull();

    // Check BYOK
    fireEvent.click(byokCheckbox);
    expect(byokCheckbox.checked).toBe(true);

    // Non-BYOK SDKs are hidden
    expect(document.body.querySelector('[data-sdk-id="agy-sdk"]')).toBeNull();
    expect(document.body.querySelector('[data-sdk-id="copilot-sdk"]')).toBeNull();

    // BYOK SDKs remain visible
    expect(document.body.querySelector('[data-sdk-id="claude-code-sdk"]')).not.toBeNull();
    expect(document.body.querySelector('[data-sdk-id="codex-sdk"]')).not.toBeNull();

    // Preview immediately snaps from non-BYOK agy-sdk to the first available BYOK SDK
    const newPreviewSdk = split.getAttribute('data-preview-sdk');
    expect(CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(newPreviewSdk!)).toBe(true);
    // Preset bar is now visible for the previewed BYOK SDK
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-bar"]')).not.toBeNull();

    // When async availability marks the auto-selected previewSdk uninstalled,
    // leaves next candidate (claude-code-sdk) unknown, and marks a later candidate (kimi-sdk) true,
    // preview snaps precisely to the later confirmed installed candidate.
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        [newPreviewSdk!]: { installed: false, reason: 'cli missing' },
        // claude-code-sdk is omitted (unknown)
        'kimi-sdk': { installed: true },
      },
    });

    await waitFor(() => {
      const updatedPreview = split.getAttribute('data-preview-sdk');
      expect(updatedPreview).toBe('kimi-sdk');
      expect(updatedPreview).not.toBe(newPreviewSdk);
      expect(updatedPreview).not.toBe(AGY_SDK_PROVIDER_ID);
      expect(CUSTOM_PROVIDER_SDK_AGENT_TYPES.has(updatedPreview!)).toBe(true);
    });

    // Uncheck BYOK restores non-BYOK SDKs
    fireEvent.click(byokCheckbox);
    expect(byokCheckbox.checked).toBe(false);
    expect(document.body.querySelector('[data-sdk-id="agy-sdk"]')).not.toBeNull();
    expect(document.body.querySelector('[data-sdk-id="copilot-sdk"]')).not.toBeNull();

    // Check BYOK again, close menu, and reopen: resets to unchecked
    fireEvent.click(byokCheckbox);
    expect(byokCheckbox.checked).toBe(true);
    fireEvent.click(trigger); // close
    await waitFor(() => expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull());
    fireEvent.click(trigger); // reopen
    const reopenedCheckbox = await waitFor(() => {
      const cb = document.body.querySelector('[data-testid="quick-sdk-byok-toggle"]') as HTMLInputElement | null;
      expect(cb).not.toBeNull();
      return cb!;
    });
    expect(reopenedCheckbox.checked).toBe(false);
  });

  it('preserves user-selected BYOK preset across SDK switches, filters LIST_MODELS, and submits ccPreset on switch', async () => {
    const { container, ws } = renderSessionControls({
      name: 'deck_agy_brain',
      agentType: AGY_SDK_PROVIDER_ID,
      modelDisplay: 'gemini-2.5-pro',
    });

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-byok-toggle"]') as HTMLInputElement);

    const listReq = ws.send.mock.calls.filter((c: any[]) => c[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        {
          name: 'glm5.3',
          authType: 'anthropic',
          env: { ANTHROPIC_MODEL: 'glm-5.3[1m]' },
          availableModels: [{ id: 'glm-5.3[1m]' }],
          defaultModel: 'glm-5.3[1m]',
        },
      ],
    });

    // Switch preview to claude-code-sdk and select BYOK preset glm5.3
    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    const presetSelect = await waitFor(() => {
      const sel = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement | null;
      expect(sel).not.toBeNull();
      return sel!;
    });
    fireEvent.change(presetSelect, { target: { value: 'glm5.3' } });
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-preset')).toBe('glm5.3');

    // Switch to codex-sdk: preset stays glm5.3, LIST_MODELS includes ccPreset, and model click submits ccPreset: 'glm5.3'
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const split = document.body.querySelector('[data-testid="quick-sdk-model-split"]') as HTMLElement;
    expect(split.getAttribute('data-preview-sdk')).toBe('codex-sdk');
    expect(split.getAttribute('data-preview-preset')).toBe('glm5.3');
    expect((document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement).value).toBe('glm5.3');

    await waitFor(() => {
      const codexListCalls = ws.send.mock.calls
        .map((c: any[]) => c[0] as Record<string, unknown>)
        .filter((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'codex-sdk' && m?.ccPreset === 'glm5.3');
      expect(codexListCalls.length).toBeGreaterThanOrEqual(1);
    });

    const codexModelBtn = document.body.querySelector('[data-cross-model-id]') as HTMLButtonElement;
    expect(codexModelBtn).not.toBeNull();
    fireEvent.click(codexModelBtn);

    await waitFor(() => {
      expect(mockApi.patchSession).toHaveBeenCalledWith('srv1', 'deck_agy_brain', expect.objectContaining({
        agentType: 'codex-sdk',
        requestedModel: codexModelBtn.getAttribute('data-cross-model-id'),
        activeModel: null,
        ccPreset: 'glm5.3',
      }));
    });
  });

  it('preserves session current ccPreset across BYOK SDK switches when BYOK mode is checked', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      ccPreset: 'glm5.3',
      requestedModel: 'glm-5.3[1m]',
    });

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    const listReq = ws.send.mock.calls.filter((c: any[]) => c[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [{ name: 'glm5.3', env: { ANTHROPIC_MODEL: 'glm-5.3[1m]' }, availableModels: [{ id: 'glm-5.3[1m]' }] }],
    });

    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-byok-toggle"]') as HTMLInputElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);

    const split = document.body.querySelector('[data-testid="quick-sdk-model-split"]') as HTMLElement;
    expect(split.getAttribute('data-preview-sdk')).toBe('codex-sdk');
    expect(split.getAttribute('data-preview-preset')).toBe('glm5.3');
    expect((document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement).value).toBe('glm5.3');
  });

  it('keeps manual preset across non-BYOK detour without leaking, keeps explicit Default (""), preserves preset across availability snap, and resets on reopen', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
    });

    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    const listReq = ws.send.mock.calls.filter((c: any[]) => c[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        { name: 'MiniMax', env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' }, availableModels: [{ id: 'MiniMax-M2.7' }] },
        { name: 'glm5.3', env: { ANTHROPIC_MODEL: 'glm-5.3[1m]' }, availableModels: [{ id: 'glm-5.3[1m]' }] },
      ],
    });

    // Manually select glm5.3 without BYOK checkbox checked
    const presetSelect = await waitFor(() => {
      const sel = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement | null;
      expect(sel).not.toBeNull();
      return sel!;
    });
    fireEvent.change(presetSelect, { target: { value: 'glm5.3' } });

    // Switch to codex-sdk -> preserved
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const split = document.body.querySelector('[data-testid="quick-sdk-model-split"]') as HTMLElement;
    expect(split.getAttribute('data-preview-preset')).toBe('glm5.3');

    // Temporarily preview non-BYOK agy-sdk -> effectivePreviewPreset is null ("") and LIST_MODELS has no ccPreset
    fireEvent.click(document.body.querySelector('[data-sdk-id="agy-sdk"]') as HTMLButtonElement);
    expect(split.getAttribute('data-preview-preset')).toBe('');
    expect(document.body.querySelector('[data-testid="quick-sdk-preset-bar"]')).toBeNull();
    await waitFor(() => {
      const agyCalls = ws.send.mock.calls
        .map((c: any[]) => c[0] as Record<string, unknown>)
        .filter((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'agy-sdk');
      expect(agyCalls.length).toBeGreaterThanOrEqual(1);
      expect(agyCalls.at(-1)?.ccPreset).toBeUndefined();
    });

    // Switch back to currentSdk (claude-code-sdk): chosen glm5.3 returns and enters preset relaunch state
    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    expect(split.getAttribute('data-preview-preset')).toBe('glm5.3');
    expect(document.body.querySelector('.quick-sdk-handoff-badge')).not.toBeNull();

    // Check BYOK, switch to codex-sdk, then emit async availability marking codex-sdk uninstalled & kimi-sdk installed -> kimi-sdk keeps glm5.3
    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-byok-toggle"]') as HTMLInputElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        'claude-code-sdk': { installed: false, reason: 'missing' },
        'codex-sdk': { installed: false, reason: 'missing' },
        'kimi-sdk': { installed: true },
      },
    });
    await waitFor(() => {
      expect(split.getAttribute('data-preview-sdk')).toBe('kimi-sdk');
    });
    expect(split.getAttribute('data-preview-preset')).toBe('glm5.3');

    // Explicitly select "" (Default), switch back to currentSdk -> stays "" instead of snapping back to MiniMax
    fireEvent.change(document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement, { target: { value: '' } });
    fireEvent.click(document.body.querySelector('[data-sdk-id="claude-code-sdk"]') as HTMLButtonElement);
    expect(split.getAttribute('data-preview-preset')).toBe('');

    // Close and reopen menu -> resets presetTouched and restores session's currentPreset ('MiniMax')
    fireEvent.click(trigger);
    await waitFor(() => expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')).toBeNull());
    fireEvent.click(trigger);
    await waitFor(() => {
      const reopenedSplit = document.body.querySelector('[data-testid="quick-sdk-model-split"]');
      expect(reopenedSplit?.getAttribute('data-preview-preset')).toBe('MiniMax');
    });
  });

  it('blocks switching to codex-sdk or codex when an explicit wireApi=chat preset is chosen while allowing Responses presets', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      activeModel: 'MiniMax-M2.7',
    });
    const trigger = container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        { name: 'ChatPreset', authType: 'openai', wireApi: 'chat', env: { OPENAI_BASE_URL: 'https://chat.example/v1', OPENAI_MODEL: 'deepseek-chat' }, availableModels: [{ id: 'deepseek-chat' }] },
        { name: 'RespPreset', authType: 'openai', wireApi: 'responses', env: { OPENAI_BASE_URL: 'https://resp.example/v1', OPENAI_MODEL: 'gpt-5.4' }, availableModels: [{ id: 'gpt-5.4' }] },
      ],
    });

    const presetSelect = await waitFor(() => {
      const sel = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement | null;
      expect(sel).not.toBeNull();
      return sel!;
    });
    fireEvent.change(presetSelect, { target: { value: 'ChatPreset' } });
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);

    await waitFor(() => {
      const alert = document.body.querySelector('[role="alert"]');
      expect(alert?.textContent).toBe('ccPreset.codexChatIncompatible');
    });
    expect(document.body.querySelector('[data-testid="quick-sdk-default-switch"]')).toBeNull();
    expect(mockApi.patchSession).not.toHaveBeenCalled();

    // Switching to OpenAI Responses preset restores model actions cleanly
    fireEvent.change(presetSelect, { target: { value: 'RespPreset' } });
    await waitFor(() => {
      expect(document.body.querySelector('[role="alert"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="quick-sdk-default-switch"]')).not.toBeNull();
    });
  });

  it('maps daemon errorCode CODEX_UNSUPPORTED_PRESET_PROTOCOL to localized ccPreset.codexChatIncompatible when cached preset metadata is stale', async () => {
    mockApi.patchSubSession.mockRejectedValueOnce(
      new ApiError(422, JSON.stringify({
        error: 'Preset "StalePreset" uses OpenAI Compatible (/chat/completions), which is not supported by Codex.',
        errorCode: 'CODEX_UNSUPPORTED_PRESET_PROTOCOL',
      })),
    );

    const { container, ws } = renderSessionControls(
      {
        name: 'deck_sub_stale-1',
        project: 'proj',
        role: 'w1',
        agentType: 'claude-code-sdk',
        ccPreset: 'StalePreset',
        activeModel: 'm1',
      },
      { subSessionId: 'stale-1' },
    );
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        // Stale browser cache thinks StalePreset is compatible Anthropic, whereas daemon has updated it to chat
        { name: 'StalePreset', authType: 'anthropic', env: { ANTHROPIC_BASE_URL: 'https://x.test', ANTHROPIC_MODEL: 'm1' }, availableModels: [{ id: 'm1' }] },
      ],
    });

    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    const switchBtn = await waitFor(() => {
      const btn = document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(switchBtn);

    await waitFor(() => {
      expect(mockApi.patchSubSession).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('ccPreset.codexChatIncompatible');
      expect(container.textContent).not.toContain('session.quickSwitch.switchFailed');
    });
  });

  it('refreshes same-SDK dynamic models via transport.list_models(force: true) for claude-code-sdk and codex-sdk without BYOK', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-5',
    });
    // Settle initial mount probe from useTransportModels
    const initClaudeReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'claude-code-sdk')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initClaudeReq.requestId,
      agentType: 'claude-code-sdk',
      models: [{ id: 'claude-sonnet-4-5' }],
    });

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    // Settle any refreshDynamic probe kicked off when opening the menu
    await waitFor(() => {
      const openReq = ws.send.mock.calls
        .filter((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'claude-code-sdk')
        .at(-1)?.[0];
      if (openReq && openReq.requestId !== initClaudeReq.requestId) {
        ws.emitMessage({
          type: TRANSPORT_MSG.MODELS_RESPONSE,
          requestId: openReq.requestId,
          agentType: 'claude-code-sdk',
          models: [{ id: 'claude-sonnet-4-5' }],
        });
      }
      const btn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
    });

    const refreshBtn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    expect(refreshBtn.getAttribute('title')).toBe('session.quickSwitch.refreshModels');

    ws.send.mockClear();
    fireEvent.click(refreshBtn);

    const forcedReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(forcedReq).toMatchObject({
      type: TRANSPORT_MSG.LIST_MODELS,
      agentType: 'claude-code-sdk',
      force: true,
    });
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(document.body.querySelector('[data-testid="quick-sdk-loading"]')).not.toBeNull();

    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: forcedReq.requestId,
      agentType: 'claude-code-sdk',
      models: [{ id: 'claude-opus-4-6' }],
    });

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-loading"]')).toBeNull();
      expect(refreshBtn.disabled).toBe(false);
      expect(document.body.textContent).toContain('Claude-opus-4-6');
    });

    cleanup();
    const codexRender = renderSessionControls({
      agentType: 'codex-sdk',
      activeModel: 'gpt-5-codex',
    });
    const initCodexReq = await waitFor(() => {
      const req = codexRender.ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'codex-sdk')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    codexRender.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initCodexReq.requestId,
      agentType: 'codex-sdk',
      models: [{ id: 'gpt-5-codex' }],
    });

    fireEvent.click(codexRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    await waitFor(() => {
      const openReq = codexRender.ws.send.mock.calls
        .filter((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'codex-sdk')
        .at(-1)?.[0];
      if (openReq && openReq.requestId !== initCodexReq.requestId) {
        codexRender.ws.emitMessage({
          type: TRANSPORT_MSG.MODELS_RESPONSE,
          requestId: openReq.requestId,
          agentType: 'codex-sdk',
          models: [{ id: 'gpt-5-codex' }],
        });
      }
      const btn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
    });

    const codexRefreshBtn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    codexRender.ws.send.mockClear();
    fireEvent.click(codexRefreshBtn);

    const codexReq = await waitFor(() => {
      const req = codexRender.ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(codexReq).toMatchObject({ agentType: 'codex-sdk', force: true });
    codexRender.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: codexReq.requestId,
      agentType: 'codex-sdk',
      models: [{ id: 'gpt-5.4-codex' }],
    });
    await waitFor(() => {
      expect(document.body.textContent).toContain('gpt-5.4-codex');
    });
  });

  it('refreshes same-SDK BYOK models for claude-code-sdk and BYO qwen without relaunching', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      activeModel: 'MiniMax-M2.7',
    });
    const initPresetReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.ccPreset === 'MiniMax')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initPresetReq.requestId,
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      models: [{ id: 'MiniMax-M2.7' }],
    });

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    await waitFor(() => {
      const openReq = ws.send.mock.calls
        .filter((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.ccPreset === 'MiniMax')
        .at(-1)?.[0];
      if (openReq && openReq.requestId !== initPresetReq.requestId) {
        ws.emitMessage({
          type: TRANSPORT_MSG.MODELS_RESPONSE,
          requestId: openReq.requestId,
          agentType: 'claude-code-sdk',
          ccPreset: 'MiniMax',
          models: [{ id: 'MiniMax-M2.7' }],
        });
      }
      const btn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
    });

    const refreshBtn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    ws.send.mockClear();
    fireEvent.click(refreshBtn);

    const forcedReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(forcedReq).toMatchObject({
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      force: true,
    });

    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: forcedReq.requestId,
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      models: [{ id: 'MiniMax-M3-Ultra' }],
    });

    await waitFor(() => {
      expect(document.body.textContent).toContain('MiniMax-M3-Ultra');
    });
    expect(mockApi.patchSession).not.toHaveBeenCalled();

    cleanup();
    const qwenRender = renderSessionControls({
      agentType: 'qwen',
      qwenAuthType: 'openai',
      qwenModel: 'qwen3-coder-plus',
    });
    const initQwenReq = await waitFor(() => {
      const req = qwenRender.ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'qwen')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    qwenRender.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initQwenReq.requestId,
      agentType: 'qwen',
      models: [{ id: 'qwen3-coder-plus' }],
    });

    fireEvent.click(qwenRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    const qwenRefreshBtn = await waitFor(() => {
      const btn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });
    qwenRender.ws.send.mockClear();
    fireEvent.click(qwenRefreshBtn);

    const qwenReq = await waitFor(() => {
      const req = qwenRender.ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(qwenReq).toMatchObject({ agentType: 'qwen', force: true });

    qwenRender.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: qwenReq.requestId,
      agentType: 'qwen',
      models: [{ id: 'qwen3-max-custom' }],
    });

    await waitFor(() => {
      expect(document.body.textContent).toContain('qwen3-max-custom');
    });
  });

  it('refreshes cross-SDK preview and shows non-blocking error banner while keeping default switch usable', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-5',
    });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    const codexSdkBtn = await waitFor(() => {
      const btn = document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(codexSdkBtn);

    await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'codex-sdk')?.[0];
      expect(req).toBeDefined();
      ws.emitMessage({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: req.requestId,
        agentType: 'codex-sdk',
        models: [{ id: 'gpt-5.3-codex' }],
      });
    });

    const refreshBtn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    await waitFor(() => expect(refreshBtn.disabled).toBe(false));

    ws.send.mockClear();
    fireEvent.click(refreshBtn);

    const forcedReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(forcedReq).toMatchObject({ agentType: 'codex-sdk', force: true });

    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: forcedReq.requestId,
      agentType: 'codex-sdk',
      models: [],
      error: 'Upstream timeout',
    });

    await waitFor(() => {
      const errBanner = document.body.querySelector('[data-testid="quick-sdk-model-error"]');
      expect(errBanner?.textContent).toBe('Upstream timeout');
    });
    const defaultSwitchBtn = document.body.querySelector('[data-testid="quick-sdk-default-switch"]') as HTMLButtonElement;
    expect(defaultSwitchBtn.disabled).toBe(false);

    // Switching preview to another SDK clears stale error banner immediately
    fireEvent.click(document.body.querySelector('[data-sdk-id="opencode-sdk"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-model-error"]')).toBeNull();
    });
  });

  it('renders disabled refresh button with explanatory tooltips for static SDKs, incompatible presets, and offline sockets', async () => {
    // Static-only SDK (qoder-sdk)
    const staticRender = renderSessionControls({
      agentType: 'qoder-sdk',
      activeModel: 'qoder-default',
    });
    fireEvent.click(staticRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    const staticRefresh = await waitFor(() => {
      const btn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(staticRefresh.disabled).toBe(true);
    expect(staticRefresh.getAttribute('title')).toBe('session.quickSwitch.refreshModelsUnsupported');

    cleanup();

    // Offline ws disables refresh with offline tooltip
    const offlineWs = makeWs();
    offlineWs.connected = false;
    const offlineRender = render(
      <QuickSdkModelMenu
        ws={offlineWs}
        activeSession={{
          name: 'deck_app_brain',
          project: 'app',
          role: 'brain',
          state: 'idle',
          projectDir: '/work/app',
          agentType: 'claude-code-sdk',
          activeModel: 'claude-sonnet-4-5',
        } as never}
        serverId="srv1"
        modelOpen={true}
        splitAllowed={true}
        currentSdk="claude-code-sdk"
        currentModel="claude-sonnet-4-5"
        sameSdkItems={[{ id: 'sonnet', label: 'Sonnet' }]}
        canRefreshSameSdkModels={true}
        onRefreshSameSdkModels={vi.fn()}
        onSelectSameSdkModel={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const offlineRefresh = await waitFor(() => {
      const btn = offlineRender.container.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(offlineRefresh.disabled).toBe(true);
    expect(offlineRefresh.getAttribute('title')).toBe('session.quickSwitch.refreshModelsOffline');

    cleanup();

    // Codex chat preset incompatibility disables refresh
    const incompatRender = renderSessionControls({
      agentType: 'claude-code-sdk',
      ccPreset: 'ChatPreset',
      activeModel: 'deepseek-chat',
    });
    fireEvent.click(incompatRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    const listReq = incompatRender.ws.send.mock.calls.filter((call: any[]) => call[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    incompatRender.ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        { name: 'ChatPreset', authType: 'openai', wireApi: 'chat', env: { OPENAI_BASE_URL: 'https://chat.example/v1' }, availableModels: [{ id: 'deepseek-chat' }] },
      ],
    });
    const presetSelect = await waitFor(() => {
      const sel = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement | null;
      expect(sel).not.toBeNull();
      return sel!;
    });
    fireEvent.change(presetSelect, { target: { value: 'ChatPreset' } });
    fireEvent.click(document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe('ccPreset.codexChatIncompatible');
    });
    const incompatRefresh = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    expect(incompatRefresh.disabled).toBe(true);
    expect(incompatRefresh.getAttribute('title')).toBe('session.quickSwitch.refreshModelsUnsupported');
  });

  it('updates visible models and dispatches selection for claude-code-cli-sdk and unpreset claude-code-sdk with non-standard model', async () => {
    // 1) claude-code-cli-sdk uses generic transport catalog & selection handler
    const cliRender = renderSessionControls({
      agentType: 'claude-code-cli-sdk',
      activeModel: 'sonnet',
    });
    const initCliReq = await waitFor(() => {
      const req = cliRender.ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'claude-code-cli-sdk')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    cliRender.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initCliReq.requestId,
      agentType: 'claude-code-cli-sdk',
      models: [{ id: 'sonnet' }],
    });

    fireEvent.click(cliRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    const cliRefresh = await waitFor(() => {
      const openReq = cliRender.ws.send.mock.calls
        .filter((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'claude-code-cli-sdk')
        .at(-1)?.[0];
      if (openReq && openReq.requestId !== initCliReq.requestId) {
        cliRender.ws.emitMessage({
          type: TRANSPORT_MSG.MODELS_RESPONSE,
          requestId: openReq.requestId,
          agentType: 'claude-code-cli-sdk',
          models: [{ id: 'sonnet' }],
        });
      }
      const btn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      expect(btn!.disabled).toBe(false);
      return btn!;
    });

    cliRender.ws.send.mockClear();
    fireEvent.click(cliRefresh);
    const forcedCliReq = await waitFor(() => {
      const req = cliRender.ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    cliRender.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: forcedCliReq.requestId,
      agentType: 'claude-code-cli-sdk',
      models: [{ id: 'claude-opus-4-6' }],
    });

    const newModelBtn = await waitFor(() => {
      expect(cliRefresh.disabled).toBe(false);
      const btns = Array.from(document.body.querySelectorAll('.quick-sdk-model-item')) as HTMLButtonElement[];
      const match = btns.find((b) => b.textContent?.includes('claude-opus-4-6'));
      expect(match).toBeDefined();
      return match!;
    });
    fireEvent.click(newModelBtn);
    expect(cliRender.ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      text: '/model claude-opus-4-6',
    }));

    cleanup();

    // 2) claude-code-sdk without ccPreset but with non-standard active model merges live models on refresh while keeping fallback beforehand
    const customClaude = renderSessionControls({
      agentType: 'claude-code-sdk',
      activeModel: 'MiniMax-M3',
      requestedModel: 'MiniMax-M3',
      modelDisplay: 'MiniMax-M3',
    });
    fireEvent.click(customClaude.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    await waitFor(() => {
      const openReq = customClaude.ws.send.mock.calls
        .filter((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'claude-code-sdk')
        .at(-1)?.[0];
      expect(openReq).toBeDefined();
      // Before live reply arrives, static fallback opus must NOT bleed in
      expect(document.body.textContent).not.toContain('opus');
      expect(document.body.textContent).toContain('MiniMax-M3');
      customClaude.ws.emitMessage({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: openReq.requestId,
        agentType: 'claude-code-sdk',
        models: [{ id: 'claude-opus-4-6' }],
      });
    });

    await waitFor(() => {
      expect(document.body.textContent).toContain('MiniMax-M3');
      expect(document.body.textContent).toContain('Claude-opus-4-6');
    });
  });

  it('never renders stale loading or error state from previous preview identity on synchronous switch to static SDK or another preset', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-5',
    });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    const listReq = ws.send.mock.calls.filter((call: any[]) => call[0]?.type === CC_PRESET_MSG.LIST).at(-1)![0];
    ws.emitMessage({
      type: CC_PRESET_MSG.LIST_RESPONSE,
      requestId: listReq.requestId,
      presets: [
        { name: 'PresetA', authType: 'anthropic', env: { ANTHROPIC_BASE_URL: 'https://a.test' }, availableModels: [{ id: 'a-1' }] },
        { name: 'PresetB', authType: 'anthropic', env: { ANTHROPIC_BASE_URL: 'https://b.test' }, availableModels: [{ id: 'b-1' }] },
      ],
    });

    const presetSelect = await waitFor(() => {
      const sel = document.body.querySelector('[data-testid="quick-sdk-preset-select"]') as HTMLSelectElement | null;
      expect(sel).not.toBeNull();
      return sel!;
    });

    // 1) Cross-preset transition while PresetA refresh is pending must not show PresetA's spinner on PresetB's synchronous commit
    fireEvent.change(presetSelect, { target: { value: 'PresetA' } });
    const initAReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.ccPreset === 'PresetA')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initAReq.requestId,
      agentType: 'claude-code-sdk',
      ccPreset: 'PresetA',
      models: [{ id: 'a-1' }],
    });
    const refreshBtn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    await waitFor(() => expect(refreshBtn.disabled).toBe(false));

    fireEvent.click(refreshBtn);
    const pendingAReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.ccPreset === 'PresetA' && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(refreshBtn.classList.contains('is-loading')).toBe(true);

    // Switching to PresetB must resolve PresetB independently and ignore late PresetA failure
    fireEvent.change(presetSelect, { target: { value: 'PresetB' } });
    const initBReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.ccPreset === 'PresetB')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initBReq.requestId,
      agentType: 'claude-code-sdk',
      ccPreset: 'PresetB',
      models: [{ id: 'b-1' }],
    });
    await waitFor(() => {
      expect(refreshBtn.classList.contains('is-loading')).toBe(false);
      expect(refreshBtn.disabled).toBe(false);
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: pendingAReq.requestId,
      agentType: 'claude-code-sdk',
      ccPreset: 'PresetA',
      models: [],
      error: 'Late PresetA error',
    });
    expect(document.body.querySelector('[data-testid="quick-sdk-model-error"]')).toBeNull();

    // 2) Switch to Default preset then cross-SDK codex-sdk and leave refresh pending
    fireEvent.change(presetSelect, { target: { value: '' } });
    fireEvent.click(await waitFor(() => document.body.querySelector('[data-sdk-id="codex-sdk"]') as HTMLButtonElement));
    const initCodexReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'codex-sdk')?.[0];
      expect(req).toBeDefined();
      return req;
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: initCodexReq.requestId,
      agentType: 'codex-sdk',
      models: [{ id: 'gpt-5-codex' }],
    });
    await waitFor(() => expect(refreshBtn.disabled).toBe(false));

    fireEvent.click(refreshBtn);
    const pendingCodexReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === 'codex-sdk' && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    expect(refreshBtn.classList.contains('is-loading')).toBe(true);
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');

    // Switch immediately to static qoder-sdk while codex-sdk refresh is still in flight;
    // on the VERY FIRST commit qoder-sdk must NOT show codex-sdk's loading spinner or refreshing title.
    fireEvent.click(document.body.querySelector('[data-sdk-id="qoder-sdk"]') as HTMLButtonElement);
    expect(refreshBtn.classList.contains('is-loading')).toBe(false);
    expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.getAttribute('title')).toBe('session.quickSwitch.refreshModelsUnsupported');

    // Late error reply for previous codex-sdk request must NOT bleed onto qoder-sdk
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: pendingCodexReq.requestId,
      agentType: 'codex-sdk',
      models: [],
      error: 'Late codex failure',
    });
    expect(refreshBtn.classList.contains('is-loading')).toBe(false);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-error"]')).toBeNull();
    expect(refreshBtn.getAttribute('title')).toBe('session.quickSwitch.refreshModelsUnsupported');
  });

  it.each([
    {
      name: 'preserves prior live Copilot models when failed refresh returns fallback list, then updates on retry',
      session: { agentType: 'copilot-sdk', activeModel: 'copilot-live-ultra' },
      initialModels: [{ id: 'copilot-live-ultra' }],
      failureModels: [{ id: 'gpt-4.1' }],
      failureError: 'copilot-sdk runtime unavailable',
      expectedDuringError: ['copilot-live-ultra'],
      forbiddenDuringError: ['gpt-4.1'],
      retryModels: [{ id: 'copilot-live-v2' }],
      expectedAfterRetry: ['copilot-live-v2'],
    },
    {
      name: 'keeps custom unpreset Claude model isolated on empty error reply, then merges on successful retry',
      session: {
        agentType: 'claude-code-sdk',
        activeModel: 'MiniMax-M3',
        requestedModel: 'MiniMax-M3',
        modelDisplay: 'MiniMax-M3',
      },
      initialModels: null,
      failureModels: [],
      failureError: 'claude-code-sdk runtime failed',
      expectedDuringError: ['MiniMax-M3'],
      forbiddenDuringError: ['opus', 'fable'],
      retryModels: [{ id: 'claude-opus-4-6' }],
      expectedAfterRetry: ['MiniMax-M3', 'Claude-opus-4-6'],
    },
  ])('$name', async ({
    session,
    initialModels,
    failureModels,
    failureError,
    expectedDuringError,
    forbiddenDuringError,
    retryModels,
    expectedAfterRetry,
  }) => {
    const { container, ws } = renderSessionControls(session);
    if (initialModels) {
      const initReq = await waitFor(() => {
        const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === session.agentType)?.[0];
        expect(req).toBeDefined();
        return req;
      });
      ws.emitMessage({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: initReq.requestId,
        agentType: session.agentType,
        models: initialModels,
      });
    }

    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    await waitFor(() => {
      const openReq = ws.send.mock.calls
        .filter((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.agentType === session.agentType)
        .at(-1)?.[0];
      expect(openReq).toBeDefined();
      ws.emitMessage({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: openReq.requestId,
        agentType: session.agentType,
        models: initialModels ?? failureModels,
        ...(initialModels ? {} : { error: failureError }),
      });
    });

    const refreshBtn = document.body.querySelector('[data-testid="quick-sdk-refresh-models"]') as HTMLButtonElement;
    await waitFor(() => expect(refreshBtn.disabled).toBe(false));

    if (initialModels) {
      ws.send.mockClear();
      fireEvent.click(refreshBtn);
      const forcedFailReq = await waitFor(() => {
        const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
        expect(req).toBeDefined();
        return req;
      });
      ws.emitMessage({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: forcedFailReq.requestId,
        agentType: session.agentType,
        models: failureModels,
        error: failureError,
      });
    }

    await waitFor(() => {
      const errBanner = document.body.querySelector('[data-testid="quick-sdk-model-error"]');
      expect(errBanner?.textContent).toBe(failureError);
      expect(refreshBtn.disabled).toBe(false);
    });
    for (const label of expectedDuringError) {
      expect(document.body.textContent).toContain(label);
    }
    for (const forbidden of forbiddenDuringError) {
      expect(document.body.textContent?.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }

    // Successful retry clears error banner and updates model list
    ws.send.mockClear();
    fireEvent.click(refreshBtn);
    const retryReq = await waitFor(() => {
      const req = ws.send.mock.calls.find((call: any[]) => call[0]?.type === TRANSPORT_MSG.LIST_MODELS && call[0]?.force === true)?.[0];
      expect(req).toBeDefined();
      return req;
    });
    ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      requestId: retryReq.requestId,
      agentType: session.agentType,
      models: retryModels,
    });

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-model-error"]')).toBeNull();
      for (const label of expectedAfterRetry) {
        expect(document.body.textContent).toContain(label);
      }
    });
  });

  it('renders one-click Install button for installable unavailable SDKs, streams progress/retry, ignores legacy/non-installable/share rows, and unlocks on completion', async () => {
    const { container, ws, onAfterAction } = renderSessionControls({ agentType: 'claude-code' });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        'claude-code': { installed: true, installable: true },
        'kimi-sdk': { installed: false, installable: true, reason: 'kimi CLI not found' },
        'codex-sdk': { installed: false, reason: 'legacy daemon without installable flag' },
        'qoder-sdk': { installed: false, installable: false, reason: 'SDK missing' },
        'opencode-sdk': { installed: true, installable: true },
      },
    });

    await waitFor(() => {
      const kimiBtn = document.body.querySelector('[data-sdk-id="kimi-sdk"]') as HTMLButtonElement;
      expect(kimiBtn.disabled).toBe(true);
      expect(kimiBtn.classList.contains('is-unavailable')).toBe(true);

      const installBtn = document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement;
      expect(installBtn).not.toBeNull();
      // Must NOT be nested inside the SDK button
      expect(kimiBtn.contains(installBtn)).toBe(false);
      expect(installBtn.textContent).toBe('session.quickSwitch.install');
    });

    // Legacy entry (no installable field) & explicit installable=false must NOT render install buttons
    expect(document.body.querySelector('[data-testid="quick-sdk-install-codex-sdk"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="quick-sdk-install-qoder-sdk"]')).toBeNull();
    // Installed SDK must NOT render install button
    expect(document.body.querySelector('[data-testid="quick-sdk-install-opencode-sdk"]')).toBeNull();

    // Click Install: sends installAgent, stays open, deduplicates repeated clicks while running
    const installBtn = document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement;
    fireEvent.click(installBtn);
    expect(ws.installAgent).toHaveBeenCalledTimes(1);
    expect(ws.installAgent).toHaveBeenCalledWith('kimi-sdk');
    expect(onAfterAction).not.toHaveBeenCalled();

    // Stage-only indeterminate progress
    await waitFor(() => {
      const prog = document.body.querySelector('[data-testid="quick-sdk-install-progress-kimi-sdk"]');
      expect(prog).not.toBeNull();
      expect(prog?.querySelector('.is-indeterminate')).not.toBeNull();
    });

    // Real byte download percentage updates progress bar
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.DOWNLOADING,
      percent: 64,
      updatedAt: Date.now() + 10,
    });
    await waitFor(() => {
      const prog = document.body.querySelector('[data-testid="quick-sdk-install-progress-kimi-sdk"]') as HTMLElement;
      expect(prog.textContent).toContain('64%');
      expect((prog.querySelector('.quick-sdk-install-progress-bar') as HTMLElement)?.style.width).toBe('64%');
      expect(prog.querySelector('.is-indeterminate')).toBeNull();
    });

    // Failure shows Retry button with error tooltip and allows retry
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
      error: 'registry timeout',
      updatedAt: Date.now() + 20,
    });
    await waitFor(() => {
      const retryBtn = document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement;
      expect(retryBtn).not.toBeNull();
      expect(retryBtn.classList.contains('is-retry')).toBe(true);
      expect(retryBtn.textContent).toBe('session.quickSwitch.installRetry');
      expect(retryBtn.title).toBe('registry timeout');
    });

    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement);
    expect(ws.installAgent).toHaveBeenCalledTimes(2);

    // Completion: daemon pushes refreshed RESULT (installed: true) + INSTALL_PROGRESS(installed)
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now() + 30,
      agents: {
        'claude-code': { installed: true, installable: true },
        'kimi-sdk': { installed: true, installable: true },
      },
    });
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.INSTALLED,
      stage: AGENT_INSTALL_STAGE.DONE,
      percent: 100,
      updatedAt: Date.now() + 35,
    });

    await waitFor(() => {
      const kimiBtn = document.body.querySelector('[data-sdk-id="kimi-sdk"]') as HTMLButtonElement;
      expect(kimiBtn.disabled).toBe(false);
      expect(kimiBtn.classList.contains('is-unavailable')).toBe(false);
      expect(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="quick-sdk-install-progress-kimi-sdk"]')).toBeNull();
    });

    // Clicking the newly unlocked SDK switches preview immediately
    fireEvent.click(document.body.querySelector('[data-sdk-id="kimi-sdk"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-model-split"]')?.getAttribute('data-preview-sdk')).toBe('kimi-sdk');
  });

  it('hides one-click Install button for share-scoped sessions', async () => {
    const { container, ws } = renderSessionControls({
      agentType: 'claude-code-sdk',
      sharedState: { targetKind: 'main', effectiveRole: 'participant', status: 'active' },
    });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: {
        'claude-code-sdk': { installed: true, installable: true },
        'kimi-sdk': { installed: false, installable: true, reason: 'kimi CLI not found' },
      },
    });

    await waitFor(() => {
      const kimiBtn = document.body.querySelector('[data-sdk-id="kimi-sdk"]') as HTMLButtonElement;
      expect(kimiBtn.disabled).toBe(true);
      expect(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]')).toBeNull();
    });
  });

  it('recovers from clock skew (+60s), rejected/offline sends, lost terminals across reconnect or menu reopen, and revokes stale install states on legacy or installable=false RESULT', async () => {
    const { container, ws, unmount } = renderSessionControls({ agentType: 'claude-code-sdk' });
    fireEvent.click(container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);

    // 1. Simulate browser clock 60 seconds ahead of daemon when clicking Install
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_800_060_000);
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 1_800_000_000,
      agents: {
        'claude-code-sdk': { installed: true, installable: true },
        'kimi-sdk': { installed: false, installable: true, reason: 'kimi CLI not found' },
        'qwen': { installed: false, installable: true, reason: 'qwen CLI not found' },
      },
    });

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]')).not.toBeNull();
    });

    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-testid="quick-sdk-install-progress-kimi-sdk"]')).not.toBeNull();

    // Daemon clock is 60s behind browser clock and returns failure 5s later: must NOT be dropped!
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.FAILED,
      stage: AGENT_INSTALL_STAGE.FAILED,
      error: 'network down',
      updatedAt: 1_800_000_005,
    });

    await waitFor(() => {
      const retry = document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement;
      expect(retry?.classList.contains('is-retry')).toBe(true);
      expect(retry?.title).toBe('network down');
    });

    // 2. Capability revocation: switching to legacy daemon (installable omitted) OR explicit installable=false clears Retry UI
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 1_800_000_010,
      agents: {
        'claude-code-sdk': { installed: true, installable: true },
        'kimi-sdk': { installed: false },
        'qwen': { installed: false, installable: false },
      },
    });

    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="quick-sdk-install-qwen"]')).toBeNull();
    });

    // 3. Re-enable capability, click Install while disconnected send returns false -> immediate Retry
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 1_800_000_020,
      agents: {
        'claude-code-sdk': { installed: true, installable: true },
        'kimi-sdk': { installed: false, installable: true },
      },
    });
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]')).not.toBeNull();
    });
    ws.installAgent.mockReturnValueOnce(false);
    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement);
    await waitFor(() => {
      const retry = document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement;
      expect(retry?.classList.contains('is-retry')).toBe(true);
      expect(retry?.title).toBe('session.quickSwitch.installErrors.offline');
    });

    // 4. Bridge authorization/validation rejection while unacked -> immediate localized Retry
    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement);
    ws.emitMessage({
      type: 'error',
      code: 'unauthorized',
      originalType: AGENT_AVAILABILITY_MSG.INSTALL,
    });
    await waitFor(() => {
      const retry = document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement;
      expect(retry?.classList.contains('is-retry')).toBe(true);
      expect(retry?.title).toBe('session.quickSwitch.installErrors.unauthorized');
    });

    // 5. Lost terminal event across disconnect + reconnect: recovers to Retry when RESULT reports still uninstalled with no running snapshot
    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement);
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.DOWNLOADING,
      percent: 30,
      updatedAt: 1_800_000_030,
    });
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-install-progress-kimi-sdk"]')?.textContent).toBe('30%');
    });

    const detectBeforeReconnect = ws.detectAgents.mock.calls.length;
    ws.emitMessage({ type: MSG_DAEMON_OFFLINE });
    ws.emitMessage({ type: MSG_DAEMON_ONLINE });
    await waitFor(() => {
      expect(ws.detectAgents.mock.calls.length).toBeGreaterThan(detectBeforeReconnect);
    });
    expect(ws.detectAgents).toHaveBeenLastCalledWith(true);

    // Daemon sends RESULT without any running snapshot for kimi-sdk -> stuck running transitions to Retry!
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 1_800_000_040,
      agents: {
        'claude-code-sdk': { installed: true, installable: true },
        'kimi-sdk': { installed: false, installable: true },
      },
    });
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]')?.classList.contains('is-retry')).toBe(true);
    });

    // 6. Close menu with active install, reopen menu -> triggers reconcile DETECT and shows replayed second-client snapshot!
    fireEvent.click(document.body.querySelector('[data-testid="quick-sdk-install-kimi-sdk"]') as HTMLButtonElement);
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.DOWNLOADING,
      percent: 55,
      updatedAt: 1_800_000_050,
    });
    unmount();

    const detectBeforeReopen = ws.detectAgents.mock.calls.length;
    const reopened = renderSessionControls({ agentType: 'claude-code-sdk' }, { ws });
    fireEvent.click(reopened.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    await waitFor(() => {
      expect(ws.detectAgents.mock.calls.length).toBeGreaterThan(detectBeforeReopen);
    });
    // Daemon replays running snapshot (e.g. 65%) then RESULT -> menu keeps live 65% progress bar!
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
      agentId: 'kimi-sdk',
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.DOWNLOADING,
      percent: 65,
      updatedAt: 1_800_000_060,
    });
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: 1_800_000_061,
      agents: {
        'claude-code-sdk': { installed: true, installable: true },
        'kimi-sdk': { installed: false, installable: true },
      },
    });
    await waitFor(() => {
      expect(document.body.querySelector('[data-testid="quick-sdk-install-progress-kimi-sdk"]')?.textContent).toBe('65%');
    });

    nowSpy.mockRestore();
  });

  it('recovers unacked pending installs to FAILED after bounded ackTimeoutMs when terminal or ack frames are dropped', async () => {
    const { useAgentAvailability } = await import('../src/hooks/useAgentAvailability.js');
    const ws = makeWs();
    let hookApi: ReturnType<typeof useAgentAvailability> | null = null;
    function Harness() {
      hookApi = useAgentAvailability(ws, { ackTimeoutMs: 40 });
      return null;
    }
    render(<Harness />);
    ws.emitMessage({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      checkedAt: Date.now(),
      agents: { 'kimi-sdk': { installed: false, installable: true } },
    });
    await waitFor(() => expect(hookApi?.availability?.['kimi-sdk']?.installable).toBe(true));

    hookApi!.installAgent('kimi-sdk');
    expect(hookApi!.installStates['kimi-sdk']?.status).toBe(AGENT_INSTALL_STATUS.RUNNING);

    await waitFor(() => {
      expect(hookApi!.installStates['kimi-sdk']?.status).toBe(AGENT_INSTALL_STATUS.FAILED);
      expect(hookApi!.installStates['kimi-sdk']?.errorCode).toBe('ack_timeout');
    });
  });

  it('recovers cleanly when menu closes before first frame or before RESULT, even if ACK timeout fires or RESULT was missed while closed', async () => {
    const { useAgentAvailability } = await import('../src/hooks/useAgentAvailability.js');

    // Sequence 1: click -> immediate unmount before first frame -> frames missed + 35ms ack timeout while closed -> reopen forces detect and unlocks
    {
      const ws = makeWs();
      let hookApi: ReturnType<typeof useAgentAvailability> | null = null;
      function Harness() {
        hookApi = useAgentAvailability(ws, { ackTimeoutMs: 35 });
        return null;
      }
      const view1 = render(<Harness />);
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        checkedAt: Date.now(),
        agents: { 'kimi-sdk': { installed: false, installable: true } },
      });
      await waitFor(() => expect(hookApi?.availability?.['kimi-sdk']?.installable).toBe(true));
      expect(ws.detectAgents).toHaveBeenCalledTimes(1);

      hookApi!.installAgent('kimi-sdk');
      view1.unmount();

      // Let ackTimeoutMs expire while unmounted
      await new Promise((r) => setTimeout(r, 60));

      const view2 = render(<Harness />);
      await waitFor(() => expect(ws.detectAgents).toHaveBeenCalledTimes(2));
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        checkedAt: Date.now() + 100,
        agents: { 'kimi-sdk': { installed: true, installable: true } },
      });
      await waitFor(() => {
        expect(hookApi?.availability?.['kimi-sdk']?.installed).toBe(true);
        expect(hookApi?.installStates['kimi-sdk']).toBeUndefined();
      });
      view2.unmount();
    }

    // Sequence 2: running -> unmount -> reopen triggers DETECT -> unmount BEFORE RESULT -> reopen again is NOT wedged by detecting=true or 60s TTL
    {
      const ws = makeWs();
      let hookApi: ReturnType<typeof useAgentAvailability> | null = null;
      function Harness() {
        hookApi = useAgentAvailability(ws);
        return null;
      }
      const view1 = render(<Harness />);
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        checkedAt: Date.now(),
        agents: { 'kimi-sdk': { installed: false, installable: true } },
      });
      await waitFor(() => expect(hookApi?.availability?.['kimi-sdk']?.installable).toBe(true));

      hookApi!.installAgent('kimi-sdk');
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
        agentId: 'kimi-sdk',
        status: AGENT_INSTALL_STATUS.RUNNING,
        stage: AGENT_INSTALL_STAGE.DOWNLOADING,
        percent: 40,
        updatedAt: Date.now() + 5,
      });
      view1.unmount();

      // Reopen 1: sends DETECT (#2), then unmount BEFORE RESULT arrives
      const view2 = render(<Harness />);
      await waitFor(() => expect(ws.detectAgents).toHaveBeenCalledTimes(2));
      view2.unmount();

      // Reopen 2: must trigger fresh DETECT (#3) rather than getting stuck on detecting=true / 60s cache!
      const view3 = render(<Harness />);
      await waitFor(() => expect(ws.detectAgents).toHaveBeenCalledTimes(3));
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        checkedAt: Date.now() + 200,
        agents: { 'kimi-sdk': { installed: true, installable: true } },
      });
      await waitFor(() => {
        expect(hookApi?.availability?.['kimi-sdk']?.installed).toBe(true);
        expect(hookApi?.installStates['kimi-sdk']).toBeUndefined();
      });
      view3.unmount();
    }

    // Sequence 3: close menu while running, daemon finishes & pushes INSTALLED + RESULT while closed -> persistent ws listener receives them cleanly
    {
      const ws = makeWs();
      let hookApi: ReturnType<typeof useAgentAvailability> | null = null;
      function Harness() {
        hookApi = useAgentAvailability(ws);
        return null;
      }
      const view1 = render(<Harness />);
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        checkedAt: Date.now(),
        agents: { 'kimi-sdk': { installed: false, installable: true } },
      });
      await waitFor(() => expect(hookApi?.availability?.['kimi-sdk']?.installable).toBe(true));
      hookApi!.installAgent('kimi-sdk');
      view1.unmount();

      // Daemon broadcasts completion while menu is closed
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.RESULT,
        checkedAt: Date.now() + 50,
        agents: { 'kimi-sdk': { installed: true, installable: true } },
      });
      ws.emitMessage({
        type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
        agentId: 'kimi-sdk',
        status: AGENT_INSTALL_STATUS.INSTALLED,
        stage: AGENT_INSTALL_STAGE.DONE,
        percent: 100,
        updatedAt: Date.now() + 60,
      });

      const view2 = render(<Harness />);
      await waitFor(() => {
        expect(hookApi?.availability?.['kimi-sdk']?.installed).toBe(true);
        expect(hookApi?.installStates['kimi-sdk']).toBeUndefined();
      });
      view2.unmount();
    }
  });

  it('excludes all 3 hidden CLI process modes from interactive SDK choices across transport and all 3 existing CLI sessions while preserving labels and same-SDK model controls', () => {
    const transportRender = renderSessionControls({
      name: 'deck_agy_brain',
      agentType: AGY_SDK_PROVIDER_ID,
      modelDisplay: 'gemini-2.5-pro',
    });
    fireEvent.click(transportRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    expect(document.body.querySelector('[data-sdk-id="claude-code"]')).toBeNull();
    expect(document.body.querySelector('[data-sdk-id="codex"]')).toBeNull();
    expect(document.body.querySelector('[data-sdk-id="opencode"]')).toBeNull();
    expect(document.body.querySelector('[data-sdk-id="claude-code-sdk"]')).not.toBeNull();
    transportRender.unmount();

    const cliCases = [
      { agentType: 'claude-code', expectedLabel: 'session.agentType.claude_code_cli', modelDisplay: 'sonnet', expectedSameModelNeedle: 'Haiku', expectedCmdNeedle: '/model haiku' },
      { agentType: 'codex', expectedLabel: 'session.agentType.codex_cli', modelDisplay: 'gpt-5-codex', expectedSameModelNeedle: 'gpt-5', expectedCmdNeedle: '/model' },
      { agentType: 'opencode', expectedLabel: 'OpenCode', modelDisplay: 'gpt-5-mini', expectedSameModelNeedle: 'gpt-5-mini', expectedCmdNeedle: null },
    ] as const;

    for (const cliCase of cliCases) {
      const cliRender = renderSessionControls({
        name: `deck_${cliCase.agentType}_brain`,
        agentType: cliCase.agentType,
        modelDisplay: cliCase.modelDisplay,
      });
      const trigger = cliRender.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      if (cliCase.agentType === 'opencode') {
        expect(trigger.title).toContain(cliCase.expectedLabel);
      }
      fireEvent.click(trigger);

      const split = document.body.querySelector('[data-testid="quick-sdk-model-split"]');
      expect(split?.getAttribute('data-preview-sdk')).toBe(cliCase.agentType);
      expect(document.body.querySelector('[data-sdk-id="claude-code"]')).toBeNull();
      expect(document.body.querySelector('[data-sdk-id="codex"]')).toBeNull();
      expect(document.body.querySelector('[data-sdk-id="opencode"]')).toBeNull();
      expect(document.body.querySelector('.quick-sdk-model-models .quick-sdk-col-title')?.textContent).toBe(cliCase.expectedLabel);

      const modelItems = Array.from(document.body.querySelectorAll('.quick-sdk-model-item')) as HTMLButtonElement[];
      const targetModel = modelItems.find((b) => b.textContent?.includes(cliCase.expectedSameModelNeedle));
      expect(targetModel).toBeDefined();
      fireEvent.click(targetModel!);
      expect(mockApi.patchSession).not.toHaveBeenCalled();
      if (cliCase.expectedCmdNeedle) {
        const payloads = [
          ...cliRender.ws.sendSessionCommand.mock.calls,
          ...cliRender.ws.sendSessionCommandUrgent.mock.calls,
          ...cliRender.ws.send.mock.calls,
        ].map((c) => JSON.stringify(c));
        expect(payloads.some((p) => p.includes(cliCase.expectedCmdNeedle!))).toBe(true);
      }
      cliRender.unmount();
      vi.clearAllMocks();
    }
  });

  it('displays model descriptions in QuickSdkModelMenu for both same-SDK and cross-SDK codebuddy-cn models', async () => {
    const rendered = renderSessionControls({
      name: 'deck_cb_brain',
      agentType: 'codebuddy-cn',
      requestedModel: 'hy4flash-free',
      activeModel: 'hy4flash-free',
    });

    const trigger = rendered.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement;
    fireEvent.click(trigger);

    const listReq = await waitFor(() => {
      const req = rendered.ws.send.mock.calls
        .map((call: unknown[]) => call[0] as Record<string, unknown>)
        .filter((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'codebuddy-cn')
        .at(-1);
      expect(req).toBeDefined();
      return req!;
    });

    rendered.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      agentType: 'codebuddy-cn',
      sessionName: 'deck_cb_brain',
      requestId: listReq.requestId,
      models: [
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', free: true },
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
      ],
      defaultModel: 'hy4flash-free',
    });

    await waitFor(() => {
      const items = Array.from(document.body.querySelectorAll('.quick-sdk-model-item')).map((el) => el.textContent);
      expect(items.some((text) => text?.includes('hy4flash-free (x0.00 credits)'))).toBe(true);
      expect(items.some((text) => text?.includes('hy4std (x0.29 credits)'))).toBe(true);
    });

    // Also switch preview to another SDK and back to codebuddy-cn cross-SDK list
    rendered.unmount();
    const crossRendered = renderSessionControls({
      name: 'deck_codex_brain',
      agentType: 'codex-sdk',
      requestedModel: 'gpt-6-sol',
    });
    fireEvent.click(crossRendered.container.querySelector('[data-testid="session-model-trigger"]') as HTMLButtonElement);
    fireEvent.click(document.body.querySelector('[data-sdk-id="codebuddy-cn"]') as HTMLButtonElement);
    const crossReq = await waitFor(() => {
      const req = crossRendered.ws.send.mock.calls
        .map((call: unknown[]) => call[0] as Record<string, unknown>)
        .filter((m) => m?.type === TRANSPORT_MSG.LIST_MODELS && m?.agentType === 'codebuddy-cn')
        .at(-1);
      expect(req).toBeDefined();
      return req!;
    });
    crossRendered.ws.emitMessage({
      type: TRANSPORT_MSG.MODELS_RESPONSE,
      agentType: 'codebuddy-cn',
      sessionName: 'deck_codex_brain',
      requestId: crossReq.requestId,
      models: [
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', free: true },
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
      ],
      defaultModel: 'hy4flash-free',
    });
    await waitFor(() => {
      const btn = document.body.querySelector('[data-cross-model-id="hy4flash-free"]') as HTMLButtonElement | null;
      expect(btn?.textContent).toContain('hy4flash-free (x0.00 credits)');
    });
    crossRendered.unmount();
  });
});
