/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { AGENT_AVAILABILITY_MSG } from '@shared/agent-availability.js';
import { ORG_UNIT_KINDS, type OrgUnitRecord } from '@shared/org-units.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';
import type { SessionInfo } from '../src/types.js';
import type { WsClient } from '../src/ws-client.js';

const mockUpdateUnit = vi.fn();
const mockUpsertBinding = vi.fn();
const mockFetchServerSessions = vi.fn();
const mockFetchCouncil = vi.fn();
const mockApplyCouncil = vi.fn();
const mockListSkills = vi.fn();

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    fetchServerSessions: (...args: unknown[]) => mockFetchServerSessions(...args),
  };
});

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(),
  createOrgUnitApi: vi.fn(),
  updateOrgUnitApi: (...args: unknown[]) => mockUpdateUnit(...args),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockUpsertBinding(...args),
}));

vi.mock('../src/api/agent-skills.js', () => ({
  listAgentSkills: (...args: unknown[]) => mockListSkills(...args),
  runAgentSkills: vi.fn(),
}));

vi.mock('../src/api/agent-mcp.js', () => ({
  listAgentMcp: vi.fn(async () => ({ servers: [], agents: [] })),
}));

vi.mock('../src/api/org-dispatches.js', () => ({
  fetchOrgDispatches: vi.fn(async () => []),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  acknowledgeAdvisoryCouncilDriftAlert: vi.fn(async () => ({ ok: true })),
  fetchAdvisoryCouncilConfig: (...args: unknown[]) => mockFetchCouncil(...args),
  applyAdvisoryCouncilConfig: (...args: unknown[]) => mockApplyCouncil(...args),
  removeAdvisoryCouncilSlot: vi.fn(async () => ({ ok: true, config: null })),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

// IMPORTANT: Real useAgentAvailability, probeAgentAvailability, and useTransportModels
// are intentionally NOT mocked here so every Round 2 P0 invariant is tested end-to-end.
import { probeAgentAvailability } from '../src/hooks/useAgentAvailability.js';
import {
  clearTransportModelCache,
  readCachedTransportModels,
  resolveTransportModelCatalogKey,
  useTransportModelsForAgents,
  writeCachedTransportModels,
} from '../src/hooks/useTransportModels.js';
import { buildDepartmentCouncilContext } from '../src/components/opc/opc-council-models.js';
import { OpcHubModal } from '../src/components/opc/OpcHubModal.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';
import { __resetOrgDispatchesStoreForTests } from '../src/stores/org-dispatches-store.js';
import { __resetOpcHubStoreForTests } from '../src/stores/opc-hub-store.js';

interface FakeWsController {
  ws: WsClient;
  emit: (msg: Record<string, unknown>) => void;
  setConnected: (connected: boolean) => void;
  detectCalls: boolean[];
  modelRequests: Record<string, unknown>[];
}

function createFakeWs(opts: {
  serverId: string;
  accountUserId?: string;
  connected?: boolean;
  onDetect?: (force: boolean, ctrl: FakeWsController) => void;
  onListModels?: (req: Record<string, unknown>, ctrl: FakeWsController) => void;
}): FakeWsController {
  const listeners = new Set<(msg: unknown) => void>();
  let connected = opts.connected ?? true;
  const ctrl: FakeWsController = {
    detectCalls: [],
    modelRequests: [],
    emit: (msg) => {
      for (const cb of [...listeners]) cb(msg);
    },
    setConnected: (next) => {
      connected = next;
    },
    ws: {
      get connected() {
        return connected;
      },
      targetsServer: (sid: string) => sid === opts.serverId,
      getServerId: () => opts.serverId,
      getExternalRelayOrigin: () => null,
      getExplicitAccountUserId: () => opts.accountUserId ?? 'u1',
      onMessage: (cb: (msg: unknown) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      detectAgents: (force?: boolean) => {
        const f = Boolean(force);
        ctrl.detectCalls.push(f);
        opts.onDetect?.(f, ctrl);
      },
      requestTransportModels: (req: Record<string, unknown>) => {
        ctrl.modelRequests.push(req);
        opts.onListModels?.(req, ctrl);
        return `req-${ctrl.modelRequests.length}`;
      },
      send: (msg: Record<string, unknown>) => {
        if (msg.type === TRANSPORT_MSG.LIST_MODELS) {
          ctrl.modelRequests.push(msg);
          opts.onListModels?.(msg, ctrl);
        }
      },
    } as unknown as WsClient,
  };
  return ctrl;
}

function makeUnit(
  id: string,
  parentId: string | null,
  name: string,
  serverId: string | null,
  sessionKey: string | null,
): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind: parentId === null ? ORG_UNIT_KINDS.GROUP : ORG_UNIT_KINDS.DEPARTMENT,
    name,
    icon: null,
    sortOrder: parentId === null ? 0 : 10,
    headServerId: serverId,
    headSessionKey: sessionKey,
    identityContent: '',
    identityHash: '',
    identityRevision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe('OPC 2.0 Round 3 counterexample tests (real availability & dynamic catalogs)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    clearTransportModelCache();
    __resetOrgUnitsStoreForTests();
    __resetOrgDispatchesStoreForTests();
    __resetOpcHubStoreForTests();
    mockListSkills.mockResolvedValue([]);
    mockFetchServerSessions.mockResolvedValue([]);
    mockFetchCouncil.mockResolvedValue({ config: null, slotIdentities: [] });
    mockApplyCouncil.mockImplementation(async (_sid: string, payload: Record<string, unknown>) => ({
      ok: true,
      config: {
        templateId: payload.templateId ?? null,
        slots: payload.slots ?? [],
        updatedAt: Date.now(),
      },
      slotIdentities: [],
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it('re-probes live availability on the same WS after logout and never returns stale cache on timeout', async () => {
    let replyStep = 0;
    const fake = createFakeWs({
      serverId: 'srv-1',
      onDetect: (_force, ctrl) => {
        replyStep += 1;
        if (replyStep === 1) {
          queueMicrotask(() => {
            ctrl.emit({
              type: AGENT_AVAILABILITY_MSG.RESULT,
              checkedAt: 1000,
              agents: { 'claude-code-sdk': { installed: true, loggedIn: true } },
            });
          });
        } else if (replyStep === 2) {
          queueMicrotask(() => {
            ctrl.emit({
              type: AGENT_AVAILABILITY_MSG.RESULT,
              checkedAt: 601_000,
              agents: { 'claude-code-sdk': { installed: true, loggedIn: false } },
            });
          });
        }
        // Step 3 intentionally never replies -> must time out as null, NOT stale cache!
      },
    });

    const first = await probeAgentAvailability(fake.ws);
    expect(first?.['claude-code-sdk']?.loggedIn).toBe(true);
    expect(fake.detectCalls).toHaveLength(1);

    const second = await probeAgentAvailability(fake.ws);
    expect(second?.['claude-code-sdk']?.loggedIn).toBe(false);
    expect(fake.detectCalls).toHaveLength(2);

    const timedOut = await probeAgentAvailability(fake.ws, { timeoutMs: 40 });
    expect(timedOut).toBeNull();
    expect(fake.detectCalls).toHaveLength(3);

    fake.setConnected(false);
    const offline = await probeAgentAvailability(fake.ws, { timeoutMs: 40 });
    expect(offline).toBeNull();
    expect(fake.detectCalls).toHaveLength(3);
  });

  it('acquires a fresh WS when resolveServerWs returns a disconnected socket, and Council modal supports retry after probe failure', async () => {
    const disconnectedWs = createFakeWs({ serverId: 'srv-2', connected: false });
    let probeCount = 0;
    const freshWs = createFakeWs({
      serverId: 'srv-2',
      connected: true,
      onDetect: (_force, ctrl) => {
        probeCount += 1;
        if (probeCount >= 2) {
          queueMicrotask(() => {
            ctrl.emit({
              type: AGENT_AVAILABILITY_MSG.RESULT,
              checkedAt: Date.now(),
              agents: { 'opencode-sdk': { installed: true, loggedIn: true } },
            });
          });
        }
      },
      onListModels: (req, ctrl) => {
        if (req.agentType === 'opencode-sdk') {
          queueMicrotask(() => {
            ctrl.emit({
              type: TRANSPORT_MSG.MODELS_RESPONSE,
              agentType: 'opencode-sdk',
              models: [{ id: 'custom-on-B-live', label: 'Custom B Live' }],
              isAuthenticated: true,
            });
          });
        }
      },
    });
    const releaseFresh = vi.fn();
    const acquireServerWs = vi.fn(async () => ({ ws: freshWs.ws, release: releaseFresh }));

    const units = [
      makeUnit('u_hq', null, 'Chairman Office', 'srv-1', 'deck_hq_brain'),
      makeUnit('u_sales', 'u_hq', 'Sales Dept', 'srv-2', 'deck_sales_brain'),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units, bindings: [] }, { accountUserId: 'u1' });
    mockFetchServerSessions.mockImplementation(async (sid: string) => (
      sid === 'srv-2'
        ? [{ name: 'deck_sales_brain', state: 'idle', agentType: 'codex-sdk', activeModel: 'gpt-5.4' }]
        : [{ name: 'deck_hq_brain', state: 'idle', agentType: 'claude-code-sdk', activeModel: 'claude-sonnet-4-6' }]
    ));

    const { getByTestId, getAllByText } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[
          { id: 'srv-1', name: 'Host A', online: true },
          { id: 'srv-2', name: 'Host B', online: true },
        ]}
        sessions={[{ name: 'deck_hq_brain', project: 'hq', role: 'brain', state: 'idle' }] as unknown as SessionInfo[]}
        resolveServerWs={(sid) => (sid === 'srv-2' ? disconnectedWs.ws : null)}
        acquireServerWs={acquireServerWs}
        onOpenAdvancedManager={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(getAllByText('opcHub.actions.configureCouncil')[1]!);
    await waitFor(() => {
      expect(acquireServerWs).toHaveBeenCalledWith('srv-2');
    });
    expect(disconnectedWs.detectCalls).toHaveLength(0);

    // Simulate daemon offline while first detect is in-flight -> shows unavailable + Retry
    await waitFor(() => {
      expect(freshWs.detectCalls.length).toBeGreaterThanOrEqual(1);
    });
    act(() => {
      freshWs.emit({ type: 'daemon.offline' });
    });
    await waitFor(() => {
      expect(getByTestId('opc-council-models-unavailable')).toBeTruthy();
      expect(getByTestId('opc-council-models-retry-btn')).toBeTruthy();
    });

    // Retry re-probes, loads live dynamic catalog for opencode-sdk on srv-2, allows selecting & saving!
    fireEvent.click(getByTestId('opc-council-models-retry-btn'));
    await waitFor(() => {
      expect(getByTestId('advisory-council-add-btn')).toBeTruthy();
      expect(freshWs.modelRequests.some((r) => r.agentType === 'opencode-sdk')).toBe(true);
    });

    fireEvent.click(getByTestId('advisory-council-add-btn'));
    await waitFor(() => {
      const selects = Array.from(document.querySelectorAll('select[data-testid^="advisory-council-model-select-"]'));
      expect(selects.some((sel) => Array.from((sel as HTMLSelectElement).options).some((o) => o.value.includes('custom-on-B-live')))).toBe(true);
    });
    const modelSelect = document.querySelector('select[data-testid^="advisory-council-model-select-"]') as HTMLSelectElement;
    const liveOption = Array.from(modelSelect.options).find((o) => o.value.includes('custom-on-B-live'))!;
    fireEvent.change(modelSelect, { target: { value: liveOption.value } });
    fireEvent.click(getByTestId('advisory-council-save-btn'));

    await waitFor(() => {
      expect(mockApplyCouncil).toHaveBeenCalled();
    });
    const [savedServerId, savedPayload] = mockApplyCouncil.mock.calls[0] as [string, { sessionName: string; slots: Array<{ agentType?: string; model?: string }> }];
    expect(savedServerId).toBe('srv-2');
    expect(savedPayload.sessionName).toBe('deck_sales_brain');
    expect(savedPayload.slots.some((s) => s.agentType === 'opencode-sdk' && s.model === 'custom-on-B-live')).toBe(true);
  });

  it('reads dynamic host-B cached model catalog even with zero opencode-sdk sessions on B', () => {
    const fakeB = createFakeWs({ serverId: 'srv-2', accountUserId: 'u1' });
    const { scope, catalogIdentity } = resolveTransportModelCatalogKey(fakeB.ws, 'opencode-sdk', {
      targetScope: 'srv-2',
    });
    writeCachedTransportModels(
      catalogIdentity,
      'opencode-sdk',
      { models: [{ id: 'custom-on-B', label: 'Custom B' }], isAuthenticated: true },
      scope,
    );

    const unitOnB = makeUnit('u_sales', 'u_hq', 'Sales Dept', 'srv-2', 'deck_sales_brain');
    const ctx = buildDepartmentCouncilContext({
      unit: unitOnB,
      serverSessions: [{ name: 'deck_sales_brain', state: 'idle', agentType: 'codex-sdk', activeModel: 'gpt-5.4' }],
      availability: { 'opencode-sdk': { installed: true, loggedIn: true } },
      hasHostConnection: true,
      targetWs: fakeB.ws,
      targetServerId: 'srv-2',
    });
    expect(ctx.availabilityStatus).toBe('ready');
    expect(ctx.availableModels.some((m) => m.agentType === 'opencode-sdk' && m.model === 'custom-on-B')).toBe(true);
  });

  it('updates an open Council modal immediately after activation and spawns only once', async () => {
    const fakeA = createFakeWs({
      serverId: 'srv-1',
      onDetect: (_force, ctrl) => {
        queueMicrotask(() => {
          ctrl.emit({
            type: AGENT_AVAILABILITY_MSG.RESULT,
            checkedAt: Date.now(),
            agents: { 'claude-code-sdk': { installed: true, loggedIn: true } },
          });
        });
      },
    });
    const unboundUnits = [
      makeUnit('u_hq', null, 'Chairman Office', 'srv-1', 'deck_hq_brain'),
      makeUnit('u_new', 'u_hq', 'New Dept', null, null),
    ];
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units: unboundUnits, bindings: [] }, { accountUserId: 'u1' });

    const onSpawnMainSession = vi.fn(async () => 'deck_new_brain');
    mockUpsertBinding.mockImplementation(async () => ({
      binding: { targetType: 'session', targetKey: 'srv-1:deck_new_brain', unitId: 'u_new' },
      snapshot: { version: 1, updatedAt: 1500, units: unboundUnits, bindings: [] },
    }));
    mockUpdateUnit.mockImplementation(async (unitId: string, patch: { headServerId?: string; headSessionKey?: string }) => {
      const updatedUnits = unboundUnits.map((u) => (
        u.id === unitId
          ? { ...u, headServerId: patch.headServerId ?? 'srv-1', headSessionKey: patch.headSessionKey ?? 'deck_new_brain' }
          : u
      ));
      return {
        unit: updatedUnits.find((u) => u.id === unitId),
        snapshot: { version: 2, updatedAt: 2000, units: updatedUnits, bindings: [] },
      };
    });
    mockFetchServerSessions.mockResolvedValue([
      { name: 'deck_hq_brain', state: 'idle', agentType: 'claude-code-sdk', activeModel: 'claude-sonnet-4-6' },
      { name: 'deck_new_brain', state: 'idle', agentType: 'claude-code-sdk', activeModel: 'claude-sonnet-4-6' },
    ]);

    const { getByTestId, queryByTestId, getAllByText } = render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onlineServers={[{ id: 'srv-1', name: 'Host A', online: true }]}
        sessions={[{ name: 'deck_hq_brain', project: 'hq', role: 'brain', state: 'idle' }] as unknown as SessionInfo[]}
        ws={fakeA.ws}
        resolveServerWs={() => fakeA.ws}
        onSpawnMainSession={onSpawnMainSession}
        onOpenAdvancedManager={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Open Council modal for the unbound dept -> shows activate button
    fireEvent.click(getAllByText('opcHub.actions.configureCouncil')[1]!);
    expect(getByTestId('opc-council-activate-btn')).toBeTruthy();

    // Activate once inside the modal -> modal MUST transition to live AdvisoryCouncilSettingsSection!
    fireEvent.click(getByTestId('opc-council-activate-btn'));
    await waitFor(() => {
      expect(onSpawnMainSession).toHaveBeenCalledTimes(1);
      expect(queryByTestId('opc-council-activate-btn')).toBeNull();
      expect(getByTestId('advisory-council-settings')).toBeTruthy();
      expect(getByTestId('opc-dept-primary-btn-u_new').textContent).toBe('opcHub.actions.openDepartmentChat');
    });
  });

  it('ignores late responses from other sessions and superseded requestIds across initial load, reconnect, and legacy send fallback', async () => {
    const fakeB = createFakeWs({ serverId: 'srv-2', accountUserId: 'u1' });
    const { scope, catalogIdentity } = resolveTransportModelCatalogKey(fakeB.ws, 'opencode-sdk', {
      targetScope: 'srv-2',
    });
    const unitOnB = makeUnit('u_sales', 'u_hq', 'Sales Dept', 'srv-2', 'deck_sales_brain');

    function BatchHarness() {
      const catalogs = useTransportModelsForAgents(fakeB.ws, ['opencode-sdk'], 'srv-2');
      const ctx = buildDepartmentCouncilContext({
        unit: unitOnB,
        serverSessions: [{ name: 'deck_sales_brain', state: 'idle', agentType: 'codex-sdk', activeModel: 'gpt-5.4' }],
        availability: { 'opencode-sdk': { installed: true, loggedIn: true } },
        hasHostConnection: true,
        targetWs: fakeB.ws,
        targetServerId: 'srv-2',
        dynamicCatalogs: catalogs,
      });
      return <div data-testid="models-out">{ctx.availableModels.map((m) => m.model).join(',')}</div>;
    }

    const { getByTestId } = render(<BatchHarness />);
    expect(fakeB.modelRequests).toHaveLength(1);
    const initialReqId = 'req-1';

    // 1. Matching response arrives -> updates UI and shared cache.
    act(() => {
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: initialReqId,
        agentType: 'opencode-sdk',
        models: [{ id: 'real-model-1', label: 'Real 1' }],
        isAuthenticated: true,
      });
    });
    await waitFor(() => {
      expect(getByTestId('models-out').textContent).toContain('real-model-1');
    });

    // 2. Late response from another session / earlier requestId / preset MUST be ignored.
    act(() => {
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: 'earlier-req',
        sessionName: 'other-session',
        agentType: 'opencode-sdk',
        models: [{ id: 'stale-other-session', label: 'Stale' }],
        isAuthenticated: true,
      });
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: 'earlier-no-session',
        agentType: 'opencode-sdk',
        models: [{ id: 'stale-wrong-id', label: 'Stale ID' }],
        isAuthenticated: true,
      });
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        sessionName: 'other-session-no-id',
        agentType: 'opencode-sdk',
        models: [{ id: 'stale-session-no-id', label: 'Stale Session' }],
        isAuthenticated: true,
      });
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        ccPreset: 'custom-preset',
        agentType: 'opencode-sdk',
        models: [{ id: 'stale-preset', label: 'Stale Preset' }],
        isAuthenticated: true,
      });
    });
    expect(getByTestId('models-out').textContent).toContain('real-model-1');
    expect(getByTestId('models-out').textContent).not.toContain('stale-');
    expect(readCachedTransportModels(catalogIdentity, 'opencode-sdk', scope)?.models.map((m) => m.id)).toEqual(['real-model-1']);

    // 3. Reconnect dispatches req-2; late req-1 MUST be ignored; req-2 updates UI & cache.
    act(() => {
      fakeB.emit({ type: 'daemon.reconnected' });
    });
    expect(fakeB.modelRequests).toHaveLength(2);
    act(() => {
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: initialReqId,
        agentType: 'opencode-sdk',
        models: [{ id: 'stale-pre-reconnect', label: 'Stale Pre-Reconnect' }],
        isAuthenticated: true,
      });
    });
    expect(getByTestId('models-out').textContent).toContain('real-model-1');
    expect(getByTestId('models-out').textContent).not.toContain('stale-pre-reconnect');
    act(() => {
      fakeB.emit({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: 'req-2',
        agentType: 'opencode-sdk',
        models: [{ id: 'real-model-2', label: 'Real 2' }],
        isAuthenticated: true,
      });
    });
    await waitFor(() => {
      expect(getByTestId('models-out').textContent).toContain('real-model-2');
    });
    expect(readCachedTransportModels(catalogIdentity, 'opencode-sdk', scope)?.models.map((m) => m.id)).toEqual(['real-model-2']);

    // 4. Legacy ws.send fallback (no requestTransportModels) also tracks requestId strictly.
    cleanup();
    clearTransportModelCache();
    const listeners = new Set<(msg: unknown) => void>();
    const sentRequests: Array<{ requestId: string }> = [];
    const legacyWs = {
      connected: true,
      targetsServer: (sid: string) => sid === 'srv-2',
      getServerId: () => 'srv-2',
      getExternalRelayOrigin: () => null,
      getExplicitAccountUserId: () => 'u1',
      onMessage: (cb: (msg: unknown) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      send: (msg: Record<string, unknown>) => {
        if (msg.type === TRANSPORT_MSG.LIST_MODELS) {
          sentRequests.push({ requestId: String(msg.requestId) });
        }
      },
    } as unknown as WsClient;
    const emitLegacy = (msg: Record<string, unknown>) => {
      for (const cb of [...listeners]) cb(msg);
    };

    function LegacyHarness() {
      const catalogs = useTransportModelsForAgents(legacyWs, ['opencode-sdk'], 'srv-2');
      const ctx = buildDepartmentCouncilContext({
        unit: unitOnB,
        serverSessions: [{ name: 'deck_sales_brain', state: 'idle', agentType: 'codex-sdk', activeModel: 'gpt-5.4' }],
        availability: { 'opencode-sdk': { installed: true, loggedIn: true } },
        hasHostConnection: true,
        targetWs: legacyWs,
        targetServerId: 'srv-2',
        dynamicCatalogs: catalogs,
      });
      return <div data-testid="legacy-models-out">{ctx.availableModels.map((m) => m.model).join(',')}</div>;
    }

    const legacyView = render(<LegacyHarness />);
    expect(sentRequests).toHaveLength(1);
    act(() => {
      emitLegacy({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: 'wrong-legacy-id',
        agentType: 'opencode-sdk',
        models: [{ id: 'stale-legacy', label: 'Stale Legacy' }],
        isAuthenticated: true,
      });
      emitLegacy({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        requestId: sentRequests[0]!.requestId,
        agentType: 'opencode-sdk',
        models: [{ id: 'legacy-real', label: 'Legacy Real' }],
        isAuthenticated: true,
      });
    });
    await waitFor(() => {
      expect(legacyView.getByTestId('legacy-models-out').textContent).toContain('legacy-real');
      expect(legacyView.getByTestId('legacy-models-out').textContent).not.toContain('stale-legacy');
    });

    // 5. Legacy broadcast with NO requestId, NO sessionName, and NO ccPreset remains accepted.
    act(() => {
      emitLegacy({
        type: TRANSPORT_MSG.MODELS_RESPONSE,
        agentType: 'opencode-sdk',
        models: [{ id: 'legacy-broadcast', label: 'Legacy Broadcast' }],
        isAuthenticated: true,
      });
    });
    await waitFor(() => {
      expect(legacyView.getByTestId('legacy-models-out').textContent).toContain('legacy-broadcast');
    });
  });
});
