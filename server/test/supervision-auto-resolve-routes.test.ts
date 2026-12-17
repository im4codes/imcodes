import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import {
  SUPERVISION_AUTO_RESOLVE_ERROR,
  SUPERVISION_AUTO_RESOLVE_MSG,
} from '../../shared/supervision-auto-resolve.js';
import {
  SUPERVISION_MODE,
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  normalizeSupervisorDefaultConfig,
} from '../../shared/supervision-config.js';
import { configFromExecutionPoolEntry } from '../../shared/execution-pool-mcp.js';

const mockUpdateSession = vi.fn();
const mockUpdateSessionTransportConfigCas = vi.fn();
const mockGetDbSessionByName = vi.fn();
const mockGetUserPref = vi.fn();
const mockSetUserPref = vi.fn();
const mockResolveHttpShareAccess = vi.fn();
const mockResolveHttpShareAccessForCoveredSession = vi.fn();
const sendToDaemonMock = vi.fn();
const sendMachineConfigRequestMock = vi.fn();
const mockDb = {
  queryOne: vi.fn(),
  query: vi.fn(async () => []),
  execute: vi.fn(async () => ({ changes: 1 })),
};

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'owner-user');
    c.set('role', 'owner');
    await next();
  },
  resolveServerRole: vi.fn(async () => 'owner'),
}));

vi.mock('../src/db/queries.js', () => ({
  getServerById: vi.fn(async () => ({ id: 'srv-1', user_id: 'owner-user' })),
  getDbSessionsByServer: vi.fn(async () => []),
  getDbSessionByName: (...args: unknown[]) => mockGetDbSessionByName(...args),
  getSubSessionById: vi.fn(async () => null),
  getSubSessionsByServer: vi.fn(async () => []),
  getUserPref: (...args: unknown[]) => mockGetUserPref(...args),
  setUserPref: (...args: unknown[]) => mockSetUserPref(...args),
  upsertDbSession: vi.fn(),
  deleteDbSession: vi.fn(),
  updateSessionLabel: vi.fn(),
  updateProjectName: vi.fn(),
  updateSession: (...args: unknown[]) => mockUpdateSession(...args),
  updateSessionTransportConfigCas: (...args: unknown[]) => mockUpdateSessionTransportConfigCas(...args),
  updateSubSession: vi.fn(),
}));

vi.mock('../src/security/crypto.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/security/crypto.js')>(),
  randomHex: vi.fn(() => 'req-auto-1'),
}));

const bridgeState = {
  taskPairEngineEnvDisabled: false,
};

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      sendToDaemon: sendToDaemonMock,
      sendMachineConfigRequest: sendMachineConfigRequestMock,
      countSharePendingCommandsForUser: () => 0,
      getActiveDispatchIdForSession: () => 'dispatch-1',
      resolveSessionIdentityProjectKey: () => null,
      isDaemonConnected: () => true,
      isTaskPairEngineEnvDisabled: () => bridgeState.taskPairEngineEnvDisabled,
      resolveSessionAgentType: async () => null,
      invalidateSessionAgentTypeCache: vi.fn(),
    }),
  },
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveHttpShareAccess: (...args: unknown[]) => mockResolveHttpShareAccess(...args),
  resolveHttpShareAccessForCoveredSession: (...args: unknown[]) => mockResolveHttpShareAccessForCoveredSession(...args),
  resolveServerMemberAccessOrShareDeny: vi.fn(async () => ({ ok: true })),
}));

const buildHttpSharedActorMock = vi.fn(async (_db: unknown, opts: { actionId: string; origin: string; coverage: { target: unknown } }) => ({
  origin: opts.origin,
  actionId: opts.actionId,
  snapshot: { target: opts.coverage.target },
}));

vi.mock('../src/share/http-shared-actor.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/share/http-shared-actor.js')>(),
  buildHttpSharedActor: (...args: unknown[]) => buildHttpSharedActorMock(...args as Parameters<typeof buildHttpSharedActorMock>),
}));

const { sessionMgmtRoutes } = await import('../src/routes/session-mgmt.js');

function buildApp() {
  const app = new Hono<{ Bindings: { DB: typeof mockDb }; Variables: { userId: string; role: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'owner-user');
    c.set('role', 'owner');
    (c as unknown as { env: { DB: typeof mockDb } }).env = { DB: mockDb };
    await next();
  });
  app.route('/api/server', sessionMgmtRoutes);
  return app;
}

function makeConfiguredDefaults() {
  return normalizeSupervisorDefaultConfig({
    backend: 'claude-code-sdk',
    model: 'sonnet',
    mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    pairEngine: 'pairs',
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [configFromExecutionPoolEntry({ provider: 'claude-code-sdk', model: 'sonnet', role: 'both', enabled: true })],
      },
      economyTaskPool: { configs: [] },
    },
  });
}

describe('POST supervision/auto-resolve routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateSession.mockReset();
    mockUpdateSessionTransportConfigCas.mockReset();
    mockGetDbSessionByName.mockReset();
    mockGetUserPref.mockReset();
    mockSetUserPref.mockReset();
    sendToDaemonMock.mockReset();
    sendMachineConfigRequestMock.mockReset();
    bridgeState.taskPairEngineEnvDisabled = false;
    mockUpdateSessionTransportConfigCas.mockResolvedValue(true);
    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'owner',
      actor: { kind: 'server-member', effectiveActorRole: 'server-manager', userId: 'owner-user' },
    });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'owner',
      actor: { kind: 'server-member', effectiveActorRole: 'server-manager', userId: 'owner-user' },
    });
    mockGetDbSessionByName.mockResolvedValue({
      server_id: 'srv-1',
      name: 'deck_app_brain',
      role: 'brain',
      agent_type: 'claude-code-sdk',
      active_model: 'opus',
      requested_model: 'opus',
      transport_config: null,
    });
  });

  it('reuses existing valid owner defaults without calling daemon probe', async () => {
    const existing = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValueOnce(JSON.stringify(existing));
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; autoConfigured: boolean };
    expect(body.ok).toBe(true);
    expect(body.autoConfigured).toBe(false);
    expect(sendMachineConfigRequestMock).not.toHaveBeenCalled();
  });

  it('probes daemon and persists defaults + enables supervised_audit on Brain session when unconfigured', async () => {
    const resolved = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValueOnce(null);
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-auto-1',
      ok: true,
      defaults: resolved,
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; autoConfigured: boolean; transportConfig: { supervision: { mode: string } } };
    expect(body.ok).toBe(true);
    expect(body.autoConfigured).toBe(true);
    expect(body.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    const savedOverride = JSON.parse(mockSetUserPref.mock.calls[0]![3] as string) as {
      enabled: boolean;
      defaults: { backend: string; model: string };
    };
    expect(savedOverride.enabled).toBe(true);
    expect(savedOverride.defaults.backend).toBe('claude-code-sdk');
    expect(savedOverride.defaults.model).toBe('sonnet');
    expect(sendMachineConfigRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: SUPERVISION_AUTO_RESOLVE_MSG.REQUEST,
        sessionName: 'deck_app_brain',
      }),
      10_000,
    );
    expect(mockSetUserPref).toHaveBeenCalledWith(
      mockDb,
      'owner-user',
      'supervision.server_override:srv-1',
      expect.any(String),
    );
    expect(mockSetUserPref).not.toHaveBeenCalledWith(
      mockDb,
      'owner-user',
      SUPERVISION_USER_DEFAULT_PREF_KEY,
      expect.any(String),
    );
    expect(mockUpdateSession).toHaveBeenCalledWith(
      mockDb,
      'srv-1',
      'deck_app_brain',
      expect.objectContaining({ transport_config: expect.objectContaining({ supervision: expect.any(Object) }) }),
    );
    expect(sendToDaemonMock).toHaveBeenCalledWith(expect.stringContaining(DAEMON_COMMAND_TYPES.SUPERVISOR_DEFAULTS_CHANGED));
    expect(sendToDaemonMock).toHaveBeenCalledWith(expect.stringContaining(DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG));
  });

  it('returns 422 NO_LOGGED_IN_PROVIDER when daemon reports zero logged-in providers', async () => {
    mockGetUserPref.mockResolvedValueOnce(null);
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-auto-1',
      ok: false,
      error: SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER,
      message: 'No logged-in AI provider is available.',
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });

    expect(res.status).toBe(422);
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe(SUPERVISION_AUTO_RESOLVE_ERROR.NO_LOGGED_IN_PROVIDER);
    expect(mockSetUserPref).not.toHaveBeenCalled();
  });

  it('rejects viewer share actor with 403', async () => {
    mockResolveHttpShareAccess.mockResolvedValueOnce({
      actor: { kind: 'share', effectiveActorRole: 'viewer' },
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
    });

    expect(res.status).toBe(403);
  });

  it('rejects sub-sessions on session auto-resolve with 403 brain_session_required', async () => {
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/sessions/deck_sub_worker1/supervision/auto-resolve', {
      method: 'POST',
    });

    expect(res.status).toBe(403);
  });

  it('repairs session snapshot whose configured execution pool is empty instead of failing with 422', async () => {
    const existingDefaults = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValueOnce(JSON.stringify(existingDefaults));
    mockGetDbSessionByName.mockResolvedValue({
      server_id: 'srv-1',
      name: 'deck_app_brain',
      role: 'brain',
      agent_type: 'claude-code-sdk',
      active_model: 'opus',
      requested_model: 'opus',
      transport_config: {
        supervision: {
          mode: SUPERVISION_MODE.OFF,
          backend: 'codex-sdk',
          model: 'gpt-5',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 2,
          maxAutoContinueStreak: 3,
          maxAutoContinueTotal: 10,
          maxAuditLoops: 3,
          taskRunPromptVersion: 'task_run_v1',
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: { configs: [] },
            economyTaskPool: { configs: [] },
          },
        },
      },
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      ok: boolean;
      transportConfig: {
        supervision: {
          mode: string;
          backend: string;
          model: string;
          executionPools: { primaryDevelopmentPool: { configs: unknown[] } };
        };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    expect(body.transportConfig.supervision.backend).toBe('claude-code-sdk');
    expect(body.transportConfig.supervision.model).toBe('sonnet');
    expect(body.transportConfig.supervision.executionPools.primaryDevelopmentPool.configs.length).toBeGreaterThan(0);
  });

  it('returns 409 stale_session_version if session supervision changed concurrently while resolving defaults', async () => {
    const resolved = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValueOnce(null);
    mockGetDbSessionByName
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        transport_config: null,
      })
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        transport_config: {
          supervision: {
            mode: SUPERVISION_MODE.OFF,
            backend: 'claude-code-sdk',
            model: 'sonnet',
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
            maxParseRetries: 2,
            maxAutoContinueStreak: 3,
            maxAutoContinueTotal: 10,
            maxAuditLoops: 3,
            taskRunPromptVersion: 'task_run_v1',
            executionPools: resolved.executionPools,
          },
        },
      });
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-auto-1',
      ok: true,
      defaults: resolved,
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('stale_session_version');
    expect(mockUpdateSession).not.toHaveBeenCalled();
  });

  it('upgrades legacy pairEngine=legacy defaults and existing session snapshots to runnable pairEngine=pairs without failing', async () => {
    const legacyDefaults = normalizeSupervisorDefaultConfig({
      backend: 'claude-code-sdk',
      model: 'sonnet',
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      pairEngine: 'legacy',
      executionPools: makeConfiguredDefaults().executionPools,
    });
    mockGetUserPref.mockResolvedValueOnce(JSON.stringify(legacyDefaults));
    mockGetDbSessionByName.mockResolvedValue({
      server_id: 'srv-1',
      name: 'deck_app_brain',
      role: 'brain',
      agent_type: 'claude-code-sdk',
      updated_at: 100,
      transport_config: {
        supervision: {
          mode: SUPERVISION_MODE.OFF,
          pairEngine: 'legacy',
          backend: 'claude-code-sdk',
          model: 'sonnet',
          timeoutMs: 30_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 2,
          maxAutoContinueStreak: 3,
          maxAutoContinueTotal: 10,
          maxAuditLoops: 3,
          taskRunPromptVersion: 'task_run_v1',
          executionPools: legacyDefaults.executionPools,
        },
      },
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      transportConfig: {
        supervision: { mode: string; pairEngine?: string; nonDeveloperAutoCollaboration?: string };
      };
    };
    expect(body.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    expect(body.transportConfig.supervision.pairEngine).toBe('legacy');
    expect(body.transportConfig.supervision.nonDeveloperAutoCollaboration).toBe('on');
  });

  it('returns 422 pair_engine_disabled when daemon deployment disables task pairs', async () => {
    bridgeState.taskPairEngineEnvDisabled = true;
    const existingDefaults = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValueOnce(JSON.stringify(existingDefaults));
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(422);
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe(SUPERVISION_AUTO_RESOLVE_ERROR.PAIR_ENGINE_DISABLED);
  });

  it('preserves concurrent non-supervision fields saved during probe and rejects concurrent OFF even when pools are already configured', async () => {
    // Case A: Pools already configured; another tab updates non-supervision transport_config field concurrently,
    // and then a third tab saves supervision OFF before CAS commit -> returns 409 without overwriting OFF.
    const existingDefaults = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValueOnce(JSON.stringify(existingDefaults));
    const concurrentOffConfig = {
      customMeta: 'kept-from-tab2',
      supervision: {
        mode: SUPERVISION_MODE.OFF,
        backend: 'claude-code-sdk',
        model: 'sonnet',
        timeoutMs: 30_000,
        promptVersion: 'supervision_decision_v1',
        maxParseRetries: 2,
        maxAutoContinueStreak: 3,
        maxAutoContinueTotal: 10,
        maxAuditLoops: 3,
        taskRunPromptVersion: 'task_run_v1',
        executionPools: existingDefaults.executionPools,
      },
    };
    mockGetDbSessionByName
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 200,
        transport_config: null,
      })
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 201,
        transport_config: null,
      })
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 202,
        transport_config: concurrentOffConfig,
      })
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 202,
        transport_config: concurrentOffConfig,
      });
    mockUpdateSessionTransportConfigCas.mockResolvedValueOnce(false);
    const app = buildApp();

    const conflictRes = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(conflictRes.status).toBe(409);
    const conflictBody = await conflictRes.json() as { error: string; transportConfig: typeof concurrentOffConfig };
    expect(conflictBody.error).toBe('stale_session_version');
    expect(conflictBody.transportConfig).toEqual(concurrentOffConfig);

    // Case B: Non-supervision field changed during daemon probe -> auto-resolve constructs update from fresh row inside transaction and preserves it!
    mockGetUserPref.mockResolvedValueOnce(null);
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-auto-1',
      ok: true,
      defaults: existingDefaults,
    });
    mockGetDbSessionByName.mockResolvedValueOnce({
      server_id: 'srv-1',
      name: 'deck_app_brain',
      role: 'brain',
      agent_type: 'claude-code-sdk',
      updated_at: 300,
      transport_config: null,
    });
    const txDb = {
      queryOne: vi.fn(async () => ({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 301,
        transport_config: { unrelatedSetting: 'from-other-tab' },
      })),
      execute: vi.fn(async () => ({ changes: 1 })),
    };
    const appWithTx = new Hono<{ Bindings: { DB: typeof mockDb & { transaction?: unknown } }; Variables: { userId: string; role: string } }>();
    appWithTx.use('*', async (c, next) => {
      c.set('userId', 'owner-user');
      c.set('role', 'owner');
      (c as unknown as { env: { DB: typeof mockDb & { transaction: (fn: (tx: typeof txDb) => Promise<unknown>) => Promise<unknown> } } }).env = {
        DB: {
          ...mockDb,
          transaction: async (fn: (tx: typeof txDb) => Promise<unknown>) => fn(txDb),
        },
      };
      await next();
    });
    appWithTx.route('/api/server', sessionMgmtRoutes);

    const mergeRes = await appWithTx.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(mergeRes.status).toBe(200);
    const mergeBody = await mergeRes.json() as { transportConfig: { unrelatedSetting?: string; supervision: { mode: string; pairEngine?: string } } };
    expect(mergeBody.transportConfig.unrelatedSetting).toBe('from-other-tab');
    expect(mergeBody.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    expect(mergeBody.transportConfig.supervision.pairEngine).toBeUndefined();
  });

  it('relays DB commit-time monotonic configVersion verbatim even when two DB commit receipts resolve in reverse order, while preserving pairEngine and Non-Dev intent', async () => {
    const existingDefaults = makeConfiguredDefaults();
    mockGetUserPref.mockResolvedValue(JSON.stringify(existingDefaults));
    const shareCoverage = {
      target: { kind: 'server', serverId: 'srv-1' } as const,
      effectiveRole: 'participant' as const,
      historyCutoffAt: 0,
      nextCoverageRecheckAt: null,
      coveringShareIds: ['share-srv-1'],
      primaryShareId: 'share-srv-1',
      authorizedAt: 1_000,
    };
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      actor: { kind: 'share', effectiveActorRole: 'participant', coverage: shareCoverage },
    });

    // Simulate Commit 1 (ON) committing first at DB version 1000 while its DB
    // receipt callback resolves late, AFTER Commit 2 (OFF) commits at DB version
    // 1001 and finishes publishing to the daemon first.
    let releaseDelayedDbReceipt!: (value: { updated: boolean; transportConfigVersion: number }) => void;
    const delayedOnDbReceipt = new Promise<{ updated: boolean; transportConfigVersion: number }>((resolve) => {
      releaseDelayedDbReceipt = resolve;
    });
    mockUpdateSessionTransportConfigCas.mockImplementationOnce(() => delayedOnDbReceipt);
    mockUpdateSession.mockResolvedValueOnce({ updated: true, transportConfigVersion: 1001 });

    mockGetDbSessionByName
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 999,
        transport_config: null,
      })
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 999,
        transport_config: null,
      })
      .mockResolvedValueOnce({
        server_id: 'srv-1',
        name: 'deck_app_brain',
        role: 'brain',
        agent_type: 'claude-code-sdk',
        updated_at: 1000,
        transport_config: {
          supervision: {
            mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
            pairEngine: 'pairs',
            nonDeveloperAutoCollaboration: 'on',
            backend: 'claude-code-sdk',
            model: 'sonnet',
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
            maxParseRetries: 2,
            maxAutoContinueStreak: 3,
            maxAutoContinueTotal: 10,
            maxAuditLoops: 3,
            taskRunPromptVersion: 'task_run_v1',
            executionPools: existingDefaults.executionPools,
          },
        },
      });

    const app = buildApp();
    const pendingOnPromise = app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    await vi.waitFor(() => {
      expect(mockUpdateSessionTransportConfigCas).toHaveBeenCalledTimes(1);
    });

    const offRes = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        supervision: { mode: SUPERVISION_MODE.OFF, nonDeveloperAutoCollaboration: 'off' },
      }),
    });
    expect(offRes.status).toBe(200);
    const offBody = await offRes.json() as {
      transportConfig: {
        supervision: {
          mode: string;
          pairEngine?: string;
          nonDeveloperAutoCollaboration?: string;
          executionPools: { state: string };
        };
      };
    };
    expect(offBody.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.OFF);
    expect(offBody.transportConfig.supervision.pairEngine).toBe('pairs');
    expect(offBody.transportConfig.supervision.nonDeveloperAutoCollaboration).toBe('off');
    expect(offBody.transportConfig.supervision.executionPools.state).toBe('configured');

    // Release delayed ON DB commit receipt (version 1000) AFTER OFF (1001) published!
    releaseDelayedDbReceipt({ updated: true, transportConfigVersion: 1000 });
    const onRes = await pendingOnPromise;
    expect(onRes.status).toBe(200);

    expect(sendToDaemonMock).toHaveBeenCalledTimes(2);
    const offRelay = JSON.parse(String(sendToDaemonMock.mock.calls[0]?.[0])) as {
      type: string;
      configVersion: number;
      transportConfig: { supervision: { mode: string; pairEngine?: string; nonDeveloperAutoCollaboration?: string } };
    };
    const delayedOnRelay = JSON.parse(String(sendToDaemonMock.mock.calls[1]?.[0])) as {
      type: string;
      configVersion: number;
      transportConfig: { supervision: { mode: string; nonDeveloperAutoCollaboration?: string } };
    };
    expect(offRelay.type).toBe(DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG);
    expect(offRelay.configVersion).toBe(1001);
    expect(offRelay.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.OFF);
    expect(offRelay.transportConfig.supervision.pairEngine).toBe('pairs');
    expect(offRelay.transportConfig.supervision.nonDeveloperAutoCollaboration).toBe('off');
    expect(delayedOnRelay.transportConfig.supervision.mode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
    expect(delayedOnRelay.transportConfig.supervision.nonDeveloperAutoCollaboration).toBe('on');
    expect(delayedOnRelay.configVersion).toBe(1000);
    expect(delayedOnRelay.configVersion).toBeLessThan(offRelay.configVersion);
  });

  it('reuses enabled device override in auto-resolve and writes share-participant auto-resolve to server override', async () => {
    const overrideDefaults = makeConfiguredDefaults();
    overrideDefaults.model = 'opus';
    mockGetUserPref
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify({ enabled: true, defaults: overrideDefaults }));
    const app = buildApp();

    const reuseRes = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    expect(reuseRes.status).toBe(200);
    await expect(reuseRes.json()).resolves.toMatchObject({
      ok: true,
      autoConfigured: false,
      defaults: expect.objectContaining({ model: 'opus' }),
    });
    expect(sendMachineConfigRequestMock).not.toHaveBeenCalled();

    // When a whole-server share participant triggers auto-resolve on an unconfigured server,
    // persist to the per-server override rather than mutating the owner's account-level defaults.
    mockResolveHttpShareAccess.mockResolvedValueOnce({
      actor: { kind: 'share', effectiveActorRole: 'participant' },
    });
    mockGetUserPref.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-share-1',
      ok: true,
      defaults: makeConfiguredDefaults(),
    });
    const shareRes = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    expect(shareRes.status).toBe(200);
    expect(mockSetUserPref).toHaveBeenCalledWith(
      mockDb,
      'owner-user',
      'supervision.server_override:srv-1',
      expect.any(String),
    );
    expect(mockSetUserPref).not.toHaveBeenCalledWith(
      mockDb,
      'owner-user',
      SUPERVISION_USER_DEFAULT_PREF_KEY,
      expect.any(String),
    );

    // Non-owner team admin/member (actor.kind='server-member', membership='admin') also writes ONLY server_override
    // and never mutates owner-user's supervision.user_default.
    mockSetUserPref.mockClear();
    mockResolveHttpShareAccess.mockResolvedValueOnce({
      membership: 'admin',
      actor: { kind: 'server-member', effectiveActorRole: 'server-manager' },
    });
    mockGetUserPref.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-member-1',
      ok: true,
      defaults: makeConfiguredDefaults(),
    });
    const memberRes = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    expect(memberRes.status).toBe(200);
    expect(mockSetUserPref).toHaveBeenCalledWith(
      mockDb,
      'owner-user',
      'supervision.server_override:srv-1',
      expect.any(String),
    );
    expect(mockSetUserPref).not.toHaveBeenCalledWith(
      mockDb,
      'owner-user',
      SUPERVISION_USER_DEFAULT_PREF_KEY,
      expect.any(String),
    );
  });

  it('re-reads scope after delayed probe when owner enables device override mid-probe and avoids polluting account defaults', async () => {
    const prefs = new Map<string, string>();
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => prefs.get(key) ?? null);
    mockSetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string, value: string) => {
      prefs.set(key, value);
    });

    let resolveProbe!: (value: Record<string, unknown>) => void;
    sendMachineConfigRequestMock.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveProbe = resolve; }),
    );
    const app = buildApp();

    // Start auto-resolve while account defaults are unconfigured and override is OFF.
    const pendingAutoResolve = app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    await vi.waitFor(() => expect(sendMachineConfigRequestMock).toHaveBeenCalledTimes(1));

    // While the probe is waiting, the owner enables device override and saves configured pools.
    const overrideDefaults = makeConfiguredDefaults();
    overrideDefaults.model = 'opus';
    const overrideRes = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/defaults', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceOverrideEnabled: true, scope: 'device', defaults: overrideDefaults }),
    });
    expect(overrideRes.status).toBe(200);

    // Delayed probe resolves with old defaults: must honor the freshly enabled configured override
    // and MUST NOT write account-level defaults or overwrite the saved override.
    const probeDefaults = makeConfiguredDefaults();
    probeDefaults.model = 'haiku';
    resolveProbe({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-delayed-1',
      ok: true,
      defaults: probeDefaults,
    });

    const autoRes = await pendingAutoResolve;
    expect(autoRes.status).toBe(200);
    await expect(autoRes.json()).resolves.toMatchObject({
      ok: true,
      autoConfigured: false,
      defaults: expect.objectContaining({ model: 'opus' }),
    });
    expect(prefs.has(SUPERVISION_USER_DEFAULT_PREF_KEY)).toBe(false);
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({
      enabled: true,
      defaults: { model: 'opus' },
    });
  });

  it('fails closed with 409 after delayed probe when owner disables device override mid-probe and neither re-enables it nor mutates account defaults', async () => {
    const prefs = new Map<string, string>();
    // Initially device override is enabled with unconfigured pools (`legacy_unconfigured`),
    // while account defaults are also unconfigured.
    prefs.set('supervision.server_override:srv-1', JSON.stringify({
      enabled: true,
      defaults: {
        backend: 'codex-sdk',
        model: 'gpt-5.4',
        executionPools: {
          state: 'legacy_unconfigured',
          primaryDevelopmentPool: { configs: [] },
          economyTaskPool: { configs: [] },
        },
      },
    }));
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => prefs.get(key) ?? null);
    mockSetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string, value: string) => {
      prefs.set(key, value);
    });

    let resolveProbe!: (value: Record<string, unknown>) => void;
    sendMachineConfigRequestMock.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveProbe = resolve; }),
    );
    const app = buildApp();

    const pendingAutoResolve = app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    await vi.waitFor(() => expect(sendMachineConfigRequestMock).toHaveBeenCalledTimes(1));

    // Owner disables device override while probe is pending.
    const disableRes = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/defaults', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceOverrideEnabled: false, scope: 'account' }),
    });
    expect(disableRes.status).toBe(200);
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({ enabled: false });

    // Delayed probe returns: must fail closed with 409 without re-enabling override or mutating account defaults!
    resolveProbe({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-delayed-2',
      ok: true,
      defaults: makeConfiguredDefaults(),
    });

    const autoRes = await pendingAutoResolve;
    expect(autoRes.status).toBe(409);
    await expect(autoRes.json()).resolves.toMatchObject({ error: 'supervision_scope_changed' });
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({ enabled: false });
    expect(prefs.has(SUPERVISION_USER_DEFAULT_PREF_KEY)).toBe(false);
  });

  it('writes exclusive-owner auto-resolve to server override and never mutates account defaults', async () => {
    const prefs = new Map<string, string>();
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => prefs.get(key) ?? null);
    mockSetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string, value: string) => {
      prefs.set(key, value);
    });
    mockDb.query.mockResolvedValue([]);
    mockResolveHttpShareAccess.mockResolvedValue({
      actor: { kind: 'owner', effectiveActorRole: 'owner' },
      membership: 'owner',
    });
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-unshared-owner-1',
      ok: true,
      defaults: makeConfiguredDefaults(),
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      autoConfigured: true,
      defaults: expect.objectContaining({ model: 'sonnet' }),
    });
    expect(prefs.has(SUPERVISION_USER_DEFAULT_PREF_KEY)).toBe(false);
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({
      enabled: true,
      defaults: { model: 'sonnet' },
    });
  });

  it('fails closed with 409 when a share participant probe started with override enabled and owner disables it mid-probe', async () => {
    const prefs = new Map<string, string>();
    prefs.set('supervision.server_override:srv-1', JSON.stringify({
      enabled: true,
      defaults: {
        backend: 'codex-sdk',
        model: 'gpt-5.4',
        executionPools: {
          state: 'legacy_unconfigured',
          primaryDevelopmentPool: { configs: [] },
          economyTaskPool: { configs: [] },
        },
      },
    }));
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => prefs.get(key) ?? null);
    mockSetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string, value: string) => {
      prefs.set(key, value);
    });

    let resolveProbe!: (value: Record<string, unknown>) => void;
    sendMachineConfigRequestMock.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveProbe = resolve; }),
    );
    mockResolveHttpShareAccess.mockResolvedValue({
      actor: { kind: 'share', effectiveActorRole: 'participant' },
    });
    const app = buildApp();

    const pendingAutoResolve = app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    await vi.waitFor(() => expect(sendMachineConfigRequestMock).toHaveBeenCalledTimes(1));

    // Owner disables override mid-probe (from another session/account request).
    mockResolveHttpShareAccess.mockResolvedValueOnce({ actor: { kind: 'owner', effectiveActorRole: 'owner' } });
    const disableRes = await app.request('/api/server/srv-1/sessions/deck_app_brain/supervision/defaults', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceOverrideEnabled: false, scope: 'account' }),
    });
    expect(disableRes.status).toBe(200);
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({ enabled: false });

    resolveProbe({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-share-race',
      ok: true,
      defaults: makeConfiguredDefaults(),
    });

    const autoRes = await pendingAutoResolve;
    expect(autoRes.status).toBe(409);
    await expect(autoRes.json()).resolves.toMatchObject({ error: 'supervision_scope_changed' });
    // Must neither re-enable device override nor mutate the owner's account defaults.
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({ enabled: false });
    expect(prefs.has(SUPERVISION_USER_DEFAULT_PREF_KEY)).toBe(false);
  });

  it('writes owner auto-resolve to server override and never mutates account defaults on shared/contributed servers', async () => {
    const prefs = new Map<string, string>();
    mockGetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string) => prefs.get(key) ?? null);
    mockSetUserPref.mockImplementation(async (_db: unknown, _userId: string, key: string, value: string) => {
      prefs.set(key, value);
    });
    mockDb.query.mockResolvedValue([{ shared: true }] as never);
    mockResolveHttpShareAccess.mockResolvedValue({
      actor: { kind: 'owner', effectiveActorRole: 'owner' },
    });
    sendMachineConfigRequestMock.mockResolvedValueOnce({
      type: SUPERVISION_AUTO_RESOLVE_MSG.RESPONSE,
      requestId: 'req-shared-owner-1',
      ok: true,
      defaults: makeConfiguredDefaults(),
    });
    const app = buildApp();

    const res = await app.request('/api/server/srv-1/supervision/auto-resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentType: 'claude-code-sdk' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      autoConfigured: true,
      defaults: expect.objectContaining({ model: 'sonnet' }),
    });
    expect(prefs.has(SUPERVISION_USER_DEFAULT_PREF_KEY)).toBe(false);
    expect(JSON.parse(prefs.get('supervision.server_override:srv-1')!)).toMatchObject({
      enabled: true,
      defaults: { model: 'sonnet' },
    });
  });
});
