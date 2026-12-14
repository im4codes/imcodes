import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import { DAEMON_MACHINE_LIST_SENT_KEYS, NODE_ROLE } from '../../shared/remote-exec.js';
import { SERVER_REMARK_ERROR } from '../../shared/server-remark.js';

const mockGetFullServersByUserId = vi.fn();
const mockGetServersByUserId = vi.fn();
const mockGetServerById = vi.fn();
const mockUpdateServerRemark = vi.fn();
const mockResolveServerRole = vi.fn();
const mockResolveControlledMachineManagementAccess = vi.fn();
const mockListAccessibleControlledMachines = vi.fn();
const mockResolveMachineOperationalUserWithReason = vi.fn();
const mockLogAudit = vi.fn(async () => {});
const mockDbQueryOne = vi.fn();

let authContext: { userId: string; role: string; nodeRole?: string; authServerId?: string } = {
  userId: 'owner-1',
  role: 'member',
};

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (
    c: { set: (key: string, value: unknown) => void },
    next: () => Promise<void>,
  ) => {
    c.set('userId', authContext.userId);
    c.set('role', authContext.role);
    if (authContext.nodeRole) c.set('nodeRole', authContext.nodeRole);
    if (authContext.authServerId) c.set('authServerId', authContext.authServerId);
    c.set('clientIp', '127.0.0.1');
    await next();
  },
  resolveServerRole: (...args: unknown[]) => mockResolveServerRole(...args),
  resolveServerMembershipRole: vi.fn(async () => null),
}));

vi.mock('../src/security/audit.js', () => ({
  logAudit: (...args: unknown[]) => mockLogAudit(...args),
}));

vi.mock('../src/security/server-share-boundary.js', () => ({
  canManageOwnPrivateDevicePolicy: vi.fn(),
  getServerPrivateDeviceBlock: vi.fn(async () => false),
  listServerPrivateDeviceBlocksForUser: vi.fn(async () => new Set()),
  setServerPrivateDeviceBlock: vi.fn(),
}));

vi.mock('../src/share/host-cli-control.js', () => ({
  computeDefaultCliControlTeamIdsForServers: vi.fn(async () => new Map()),
  isHostCliControlEnabled: vi.fn(() => false),
  normalizeCliControlTeamIds: vi.fn(),
  resolveHostCliControlContext: vi.fn(),
  resolveHostCliControlPolicy: vi.fn(async () => ({ enabled: false })),
}));

vi.mock('../src/share/machine-access.js', () => ({
  listAccessibleControlledMachines: (...args: unknown[]) => mockListAccessibleControlledMachines(...args),
  listHostCliControlledMachines: vi.fn(async () => []),
  resolveControlledMachineManagementAccess: (...args: unknown[]) => mockResolveControlledMachineManagementAccess(...args),
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  listActorOperableMachineAccess: vi.fn(async () => []),
  resolveMachineOperationalUserWithReason: (...args: unknown[]) => mockResolveMachineOperationalUserWithReason(...args),
}));

vi.mock('../src/services/remote-desktop-host-identity.js', () => ({
  backfillCanonicalHosts: vi.fn(async () => {}),
}));

vi.mock('../src/services/controlled-node-artifact-catalog.js', () => ({
  checkControlledNodeUpgradeArtifactAvailability: vi.fn(async () => false),
  resolveControlledNodeUpgradeArtifactAvailability: vi.fn(async () => ({ configured: false, available: true })),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({}),
    find: vi.fn(() => undefined),
  },
}));

vi.mock('../src/db/queries.js', () => ({
  getFullServersByUserId: (...args: unknown[]) => mockGetFullServersByUserId(...args),
  getServersByUserId: (...args: unknown[]) => mockGetServersByUserId(...args),
  getServerById: (...args: unknown[]) => mockGetServerById(...args),
  updateServerRemark: (...args: unknown[]) => mockUpdateServerRemark(...args),
  updateServerHeartbeat: vi.fn(),
  updateServerName: vi.fn(),
  deleteServer: vi.fn(),
  getPlatformBotOwnerId: vi.fn(),
  upsertChannelBinding: vi.fn(),
  getServerSharedContextRuntimeConfig: vi.fn(),
  patchServerSharedContextMemorySettings: vi.fn(),
  updateServerSharedContextRuntimeConfig: vi.fn(),
  getUserPref: vi.fn(),
  setUserPref: vi.fn(),
}));

function makeEnv(): Env {
  return {
    DB: { queryOne: (...args: unknown[]) => mockDbQueryOne(...args) } as never,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'test',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    DATABASE_URL: '',
  } as Env;
}

async function buildApp() {
  const [{ serverRoutes }, { machinesRoutes }] = await Promise.all([
    import('../src/routes/server.js'),
    import('../src/routes/machines.js'),
  ]);
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, makeEnv());
    await next();
  });
  app.route('/api/server', serverRoutes);
  app.route('/api/machines', machinesRoutes);
  return app;
}

describe('server and machine remark routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authContext = { userId: 'owner-1', role: 'member' };
    mockGetFullServersByUserId.mockResolvedValue([
      {
        id: 'srv-1',
        user_id: 'owner-1',
        name: 'Build Box',
        remark: '东京GPU主节点',
        status: 'online',
        last_heartbeat_at: 1000,
        daemon_version: '2026.5.1',
        created_at: 500,
      },
      {
        id: 'srv-2',
        user_id: 'owner-1',
        name: 'Edge Box',
        remark: null,
        status: 'offline',
        last_heartbeat_at: null,
        daemon_version: '2026.5.1',
        created_at: 400,
      },
    ]);
    mockGetServerById.mockResolvedValue({
      id: 'srv-1',
      user_id: 'owner-1',
      name: 'Build Box',
      remark: 'old',
    });
    mockResolveServerRole.mockResolvedValue('owner');
    mockUpdateServerRemark.mockResolvedValue(true);
    mockResolveControlledMachineManagementAccess.mockResolvedValue({ accessRole: 'owner' });
    mockDbQueryOne.mockResolvedValue({ previous_remark: 'old-node-remark' });
    mockResolveMachineOperationalUserWithReason.mockResolvedValue({
      ok: true,
      user: { userId: 'owner-1', authorityKind: 'owner' },
    });
    mockListAccessibleControlledMachines.mockResolvedValue([
      {
        id: 'ctl-1',
        user_id: 'owner-1',
        node_id: '1000000001',
        ref_name: 'gpu-a',
        display_name: 'GPU Node A',
        remark: '20字以内受控节点备注测试零一二三四',
        status: 'online',
        node_role: NODE_ROLE.CONTROLLED,
        last_heartbeat_at: Date.now(),
        created_at: 100,
        last_online_at: null,
        last_offline_at: null,
        exec_enabled: true,
        os: 'linux',
        arch: 'x86_64',
        abi_profile: null,
        daemon_version: null,
        auto_unlock_configured: false,
        revoked_at: null,
        access_role: 'owner',
        access_expires_at: null,
        access_source: 'owner',
        exec_granted: false,
        can_rename: true,
        host_server_id: null,
        remote_desktop_host_id: null,
        team_ids: [],
        team_names: [],
        controlled_capabilities: [],
        controlled_upgrade_status: null,
        controlled_upgrade_target_version: null,
        controlled_upgrade_reason: null,
        controlled_worker_refresh_attempt_id: null,
        controlled_worker_refresh_phase: null,
        controlled_worker_refresh_installed_version: null,
        controlled_worker_refresh_target_version: null,
        controlled_worker_refresh_artifact_sha256: null,
        controlled_worker_refresh_reason: null,
        controlled_worker_refresh_recorded_at: null,
      },
    ]);
  });

  it('GET /api/server returns remark when present and omits when null', async () => {
    const app = await buildApp();
    const res = await app.request('/api/server');
    expect(res.status).toBe(200);
    const body = await res.json() as { servers: Array<{ id: string; remark?: string }> };
    expect(body.servers[0]?.remark).toBe('东京GPU主节点');
    expect('remark' in (body.servers[1] ?? {})).toBe(false);
  });

  it('PATCH /api/server/:id/remark enforces 20 codepoints, clears on empty/null, and blocks non-owners', async () => {
    const app = await buildApp();

    const cjk20 = '一二三四五六七八九十一二三四五六七八九十';
    const okRes = await app.request('/api/server/srv-1/remark', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: `  ${cjk20}  ` }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, remark: cjk20 });
    expect(mockUpdateServerRemark).toHaveBeenCalledWith(expect.anything(), 'srv-1', 'owner-1', cjk20);
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'server.remark.update', serverId: 'srv-1' }),
      expect.anything(),
    );

    const clearRes = await app.request('/api/server/srv-1/remark', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: '   ' }),
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ ok: true, remark: null });
    expect(mockUpdateServerRemark).toHaveBeenLastCalledWith(expect.anything(), 'srv-1', 'owner-1', null);

    const tooLongRes = await app.request('/api/server/srv-1/remark', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: '123456789012345678901' }),
    });
    expect(tooLongRes.status).toBe(400);
    expect(await tooLongRes.json()).toEqual({ error: SERVER_REMARK_ERROR });

    mockResolveServerRole.mockResolvedValueOnce('participant');
    const forbiddenRes = await app.request('/api/server/srv-1/remark', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: 'nope' }),
    });
    expect(forbiddenRes.status).toBe(404);
  });

  it('GET /api/machines exposes remark to browser users while stripping it for authenticated daemons', async () => {
    const app = await buildApp();

    const browserRes = await app.request('/api/machines');
    expect(browserRes.status).toBe(200);
    const browserBody = await browserRes.json() as { machines: Array<Record<string, unknown>> };
    expect(browserBody.machines[0]?.remark).toBe('20字以内受控节点备注测试零一二三四');

    authContext = { userId: 'owner-1', role: 'member', nodeRole: NODE_ROLE.FULL, authServerId: 'srv-full' };
    const daemonRes = await app.request('/api/machines');
    expect(daemonRes.status).toBe(200);
    const daemonBody = await daemonRes.json() as { machines: Array<Record<string, unknown>> };
    expect('remark' in (daemonBody.machines[0] ?? {})).toBe(false);
    for (const key of Object.keys(daemonBody.machines[0] ?? {})) {
      expect((DAEMON_MACHINE_LIST_SENT_KEYS as readonly string[]).includes(key)).toBe(true);
    }
  });

  it('POST /api/machines/:serverId/remark validates length, uses rename scope ACL, and clears empty strings', async () => {
    const app = await buildApp();

    const okRes = await app.request('/api/machines/ctl-1/remark', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: '  GPU\nWorker 01  ' }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, remark: 'GPU Worker 01' });
    expect(mockResolveControlledMachineManagementAccess).toHaveBeenCalledWith(
      expect.anything(),
      'owner-1',
      'ctl-1',
      expect.any(Number),
      'rename',
    );
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'machine.remark.update' }),
      expect.anything(),
    );

    const clearRes = await app.request('/api/machines/ctl-1/remark', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: null }),
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ ok: true, remark: null });

    const tooLongRes = await app.request('/api/machines/ctl-1/remark', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: '🚀'.repeat(21) }),
    });
    expect(tooLongRes.status).toBe(400);
    expect(await tooLongRes.json()).toEqual({ error: SERVER_REMARK_ERROR });

    mockResolveControlledMachineManagementAccess.mockResolvedValueOnce(null);
    const deniedRes = await app.request('/api/machines/ctl-1/remark', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark: 'viewer-edit' }),
    });
    expect(deniedRes.status).toBe(404);
  });
});
