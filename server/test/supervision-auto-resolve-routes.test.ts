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
  updateSubSession: vi.fn(),
}));

vi.mock('../src/security/crypto.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/security/crypto.js')>(),
  randomHex: vi.fn(() => 'req-auto-1'),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      sendToDaemon: sendToDaemonMock,
      sendMachineConfigRequest: sendMachineConfigRequestMock,
      countSharePendingCommandsForUser: () => 0,
      getActiveDispatchIdForSession: () => 'dispatch-1',
      resolveSessionIdentityProjectKey: () => null,
      isDaemonConnected: () => true,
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
    mockResolveHttpShareAccess.mockResolvedValue({ actor: { kind: 'owner', userId: 'owner-user' } });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({ actor: { kind: 'owner', userId: 'owner-user' } });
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
    const savedPref = JSON.parse(mockSetUserPref.mock.calls[0]![3] as string) as { backend: string; model: string };
    expect(savedPref.backend).toBe('claude-code-sdk');
    expect(savedPref.model).toBe('sonnet');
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
});
