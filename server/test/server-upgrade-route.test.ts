import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';

const mockGetServersByUserId = vi.fn();
const mockGetFullServersByUserId = vi.fn();
const mockSendToDaemon = vi.fn();
const mockRequestDaemonUpgrade = vi.fn();
const mockDaemonUpgradeStatus = vi.fn();
const mockDeleteServer = vi.fn();
const mockResolveServerRole = vi.fn();
const mockResolveServerMembershipRole = vi.fn();
const mockGetServerById = vi.fn();
const mockResolveControlledMachineManagementAccess = vi.fn();
const mockWsBridgeFind = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    c.set('role', 'member');
    await next();
  },
  resolveServerRole: (...args: unknown[]) => mockResolveServerRole(...args),
  resolveServerMembershipRole: (...args: unknown[]) => mockResolveServerMembershipRole(...args),
}));

vi.mock('../src/share/machine-access.js', () => ({
  resolveControlledMachineManagementAccess: (...args: unknown[]) => mockResolveControlledMachineManagementAccess(...args),
}));

vi.mock('../src/db/queries.js', () => ({
  getFullServersByUserId: (...args: unknown[]) => mockGetFullServersByUserId(...args),
  getServersByUserId: (...args: unknown[]) => mockGetServersByUserId(...args),
  getServerById: (...args: unknown[]) => mockGetServerById(...args),
  updateServerHeartbeat: vi.fn(),
  updateServerName: vi.fn(),
  deleteServer: (...args: unknown[]) => mockDeleteServer(...args),
  upsertChannelBinding: vi.fn(),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      sendToDaemon: (...args: unknown[]) => mockSendToDaemon(...args),
      requestDaemonUpgrade: (...args: unknown[]) => mockRequestDaemonUpgrade(...args),
      daemonUpgradeStatus: (...args: unknown[]) => mockDaemonUpgradeStatus(...args),
    }),
    find: (...args: unknown[]) => mockWsBridgeFind(...args),
  },
}));

function makeEnv(): Env {
  return {
    DB: {} as never,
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

async function buildTestApp() {
  const { serverRoutes } = await import('../src/routes/server.js');
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, makeEnv());
    await next();
  });
  app.route('/api/server', serverRoutes);
  return app;
}

describe('server routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServersByUserId.mockResolvedValue([{ id: 'srv-1', name: 'Alpha' }]);
    mockGetFullServersByUserId.mockResolvedValue([{ id: 'srv-1', name: 'Alpha' }]);
    mockRequestDaemonUpgrade.mockReturnValue({
      ok: true,
      upgradeId: 'upgrade-1',
      targetVersion: 'latest',
      deliveryStatus: 'sent',
    });
    mockDaemonUpgradeStatus.mockReturnValue({
      currentVersion: '2026.4.904-dev.876',
      upgrade: {
        upgradeId: 'upgrade-1', targetVersion: '2026.4.905-dev.877', source: 'manual',
        status: 'pending_offline', createdAt: 10, updatedAt: 20, lastSentAt: null,
      },
    });
    mockDeleteServer.mockResolvedValue(true);
    mockResolveServerRole.mockResolvedValue('owner');
    mockResolveServerMembershipRole.mockResolvedValue('owner');
    mockGetServerById.mockResolvedValue({ id: 'srv-1', user_id: 'user-1', name: 'Alpha' });
    mockResolveControlledMachineManagementAccess.mockResolvedValue(null);
    mockWsBridgeFind.mockReturnValue(undefined);
    delete process.env.APP_VERSION;
  });

  it('GET /api/server returns persisted daemonVersion', async () => {
    mockGetFullServersByUserId.mockResolvedValue([{
      id: 'srv-1',
      user_id: 'user-1',
      name: 'Alpha',
      status: 'online',
      last_heartbeat_at: 123,
      daemon_version: '2026.5.2047-dev.2025',
      created_at: 99,
    }]);
    const app = await buildTestApp();

    const res = await app.request('/api/server');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      servers: [{
        id: 'srv-1',
        name: 'Alpha',
        status: 'online',
        lastHeartbeatAt: 123,
        daemonVersion: '2026.5.2047-dev.2025',
        latestDaemonVersion: null,
        createdAt: 99,
        isOwner: true,
        memberRole: 'owner',
        blockMyPrivateDevices: false,
        cliControlEnabled: false,
        cliControlAutoUnlockEnabled: false,
        cliControlTeamIds: null,
        defaultCliControlTeamIds: [],
        cliControlRuntimeStatus: 'disabled',
      }],
    });
  });

  it('GET /api/server merges live bridge heartbeat for connected daemon when newer', async () => {
    mockGetFullServersByUserId.mockResolvedValue([{
      id: 'srv-1',
      name: 'Alpha',
      status: 'online',
      last_heartbeat_at: 100_000,
      daemon_version: '2026.5.2047-dev.2025',
      created_at: 99,
    }]);
    mockWsBridgeFind.mockReturnValue({
      isDaemonConnected: () => true,
      getLastHeartbeatAt: () => 180_000,
    });
    const app = await buildTestApp();

    const res = await app.request('/api/server');

    expect(res.status).toBe(200);
    const body = await res.json() as { servers: Array<{ lastHeartbeatAt: number }> };
    expect(body.servers[0].lastHeartbeatAt).toBe(180_000);
  });

  it('GET /api/server does not override offline status or heartbeat with bridge', async () => {
    mockGetFullServersByUserId.mockResolvedValue([{
      id: 'srv-1',
      name: 'Alpha',
      status: 'offline',
      last_heartbeat_at: 50_000,
      daemon_version: '2026.5.2047-dev.2025',
      created_at: 99,
    }]);
    mockWsBridgeFind.mockReturnValue({
      isDaemonConnected: () => true,
      getLastHeartbeatAt: () => 180_000,
    });
    const app = await buildTestApp();

    const res = await app.request('/api/server');

    expect(res.status).toBe(200);
    const body = await res.json() as { servers: Array<{ status: string; lastHeartbeatAt: number }> };
    expect(body.servers[0].status).toBe('offline');
    expect(body.servers[0].lastHeartbeatAt).toBe(50_000);
  });

  it('GET /api/server exposes the configured latest daemon version', async () => {
    process.env.APP_VERSION = '2026.4.905-dev.877';
    mockGetFullServersByUserId.mockResolvedValue([{
      id: 'srv-1',
      user_id: 'user-1',
      name: 'Alpha',
      daemon_version: '2026.4.904-dev.876',
    }]);
    const app = await buildTestApp();

    const res = await app.request('/api/server');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      servers: [{
        id: 'srv-1',
        name: 'Alpha',
        daemonVersion: '2026.4.904-dev.876',
        latestDaemonVersion: '2026.4.905-dev.877',
        isOwner: true,
        memberRole: 'owner',
        blockMyPrivateDevices: false,
        cliControlEnabled: false,
        cliControlAutoUnlockEnabled: false,
        cliControlTeamIds: null,
        defaultCliControlTeamIds: [],
        cliControlRuntimeStatus: 'disabled',
      }],
    });
  });

  it('requests daemon.upgrade with the server app version as targetVersion', async () => {
    process.env.APP_VERSION = '2026.4.905-dev.877';
    mockRequestDaemonUpgrade.mockReturnValue({
      ok: true,
      upgradeId: 'upgrade-1',
      targetVersion: '2026.4.905-dev.877',
      deliveryStatus: 'sent',
    });
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      upgradeId: 'upgrade-1',
      targetVersion: '2026.4.905-dev.877',
      deliveryStatus: 'sent',
    });
    expect(mockRequestDaemonUpgrade).toHaveBeenCalledWith({
      targetVersion: '2026.4.905-dev.877',
      source: 'manual',
    });
    expect(mockSendToDaemon).not.toHaveBeenCalled();
  });

  it('returns authoritative upgrade status and latest version for an authorized operator', async () => {
    process.env.APP_VERSION = '2026.4.905-dev.877';
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/upgrade');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      currentVersion: '2026.4.904-dev.876',
      latestVersion: '2026.4.905-dev.877',
      upgrade: expect.objectContaining({ status: 'pending_offline', upgradeId: 'upgrade-1' }),
    });
    expect(mockDaemonUpgradeStatus).toHaveBeenCalledTimes(1);
  });

  it('does not expose upgrade status to an unauthorized viewer', async () => {
    mockResolveServerRole.mockResolvedValueOnce('none');
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/upgrade');
    expect(res.status).toBe(404);
    expect(mockDaemonUpgradeStatus).not.toHaveBeenCalled();
  });

  it('requests latest only when APP_VERSION is unavailable', async () => {
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(mockRequestDaemonUpgrade).toHaveBeenCalledWith({
      targetVersion: undefined,
      source: 'manual',
    });
  });

  it('passes force through only for an explicit force:true in the confirmation body', async () => {
    process.env.APP_VERSION = '2026.4.905-dev.877';
    const app = await buildTestApp();
    const post = (body?: BodyInit) => app.request('/api/server/srv-1/upgrade', {
      method: 'POST',
      ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/json' } }),
    });

    expect((await post(JSON.stringify({ force: true }))).status).toBe(200);
    expect(mockRequestDaemonUpgrade).toHaveBeenLastCalledWith({
      targetVersion: '2026.4.905-dev.877',
      source: 'manual',
      force: true,
    });

    for (const body of [JSON.stringify({ force: false }), JSON.stringify({ force: 'true' }), JSON.stringify({ force: 1 }), '{not json', JSON.stringify(['force'])]) {
      mockRequestDaemonUpgrade.mockClear();
      await post(body);
      expect(mockRequestDaemonUpgrade).toHaveBeenLastCalledWith({
        targetVersion: '2026.4.905-dev.877',
        source: 'manual',
      });
    }
  });

  it('does not let a user without a server role force an upgrade', async () => {
    mockResolveServerMembershipRole.mockResolvedValueOnce('none');
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/upgrade', {
      method: 'POST',
      body: JSON.stringify({ force: true }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(404);
    expect(mockRequestDaemonUpgrade).not.toHaveBeenCalled();
  });

  it('rejects a whole-server share participant on POST /:id/upgrade even when resolveServerRole returns owner', async () => {
    mockResolveServerRole.mockResolvedValueOnce('owner');
    mockResolveServerMembershipRole.mockResolvedValueOnce('none');
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(mockRequestDaemonUpgrade).not.toHaveBeenCalled();
  });

  it('exposes the automatic-upgrade status to the card', async () => {
    mockDaemonUpgradeStatus.mockReturnValueOnce({
      currentVersion: '2026.4.904-dev.876',
      upgrade: null,
      autoUpgrade: { status: 'deferred', reason: 'session_busy', targetVersion: '2026.4.905-dev.877', nextRetryAt: 123 },
    });
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1/upgrade');
    expect(await res.json()).toMatchObject({
      autoUpgrade: { status: 'deferred', reason: 'session_busy', nextRetryAt: 123 },
    });
  });

  it('rejects a user with neither membership nor a shared-server operator grant', async () => {
    mockResolveServerMembershipRole.mockResolvedValueOnce('none');
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(mockRequestDaemonUpgrade).not.toHaveBeenCalled();
  });

  it('returns 400 when the upgrade target is invalid', async () => {
    process.env.APP_VERSION = '2026.4.905-dev.877;touch /tmp/pwn';
    mockRequestDaemonUpgrade.mockReturnValue({
      ok: false,
      deliveryStatus: 'invalid_target',
      reason: 'invalid_target_version',
    });
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'invalid_target_version',
      deliveryStatus: 'invalid_target',
    });
  });

  it('surfaces npm publication gate state without pretending the upgrade was sent', async () => {
    process.env.APP_VERSION = '2026.4.905-dev.877';
    mockRequestDaemonUpgrade.mockReturnValue({
      ok: true,
      upgradeId: 'upgrade-1',
      targetVersion: '2026.4.905-dev.877',
      deliveryStatus: 'pending_publication',
      nextAttemptAt: '2026-05-06T12:00:15.000Z',
      reason: 'target_version_not_published',
    });
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      upgradeId: 'upgrade-1',
      targetVersion: '2026.4.905-dev.877',
      deliveryStatus: 'pending_publication',
      nextAttemptAt: '2026-05-06T12:00:15.000Z',
      reason: 'target_version_not_published',
    });
  });

  it('does not notify daemon when server delete authorization fails', async () => {
    mockDeleteServer.mockResolvedValueOnce(false);
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1', { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expect(mockDeleteServer).toHaveBeenCalledWith(expect.anything(), 'srv-1', 'user-1');
    expect(mockSendToDaemon).not.toHaveBeenCalled();
  });

  it('deletes an offline server even when its daemon cannot be notified', async () => {
    mockGetServerById.mockResolvedValueOnce({ id: 'srv-1', user_id: 'user-1', status: 'offline' });
    mockSendToDaemon.mockImplementationOnce(() => { throw new Error('offline'); });
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockDeleteServer).toHaveBeenCalledOnce();
  });

  it.each(['participant', 'viewer', null])('rejects deletion by %s before touching data or daemon', async (role) => {
    mockResolveServerRole.mockResolvedValueOnce(role);
    const app = await buildTestApp();
    const res = await app.request('/api/server/srv-1', { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(mockDeleteServer).not.toHaveBeenCalled();
    expect(mockSendToDaemon).not.toHaveBeenCalled();
  });

  it('rejects whole-server participant rename and delete even when resolveServerRole returns owner', async () => {
    mockResolveServerRole.mockResolvedValue('owner');
    mockGetServerById.mockResolvedValue({ id: 'srv-1', user_id: 'owner-user', name: 'Alpha' });
    const app = await buildTestApp();

    const renameRes = await app.request('/api/server/srv-1/name', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    expect(renameRes.status).toBe(404);

    const delRes = await app.request('/api/server/srv-1', { method: 'DELETE' });
    expect(delRes.status).toBe(404);
    expect(mockDeleteServer).not.toHaveBeenCalled();
    expect(mockSendToDaemon).not.toHaveBeenCalled();
  });

  it('enforces owner-only controlled-node access on POST /:id/upgrade even without IMCODES_NODE_EXE_DIR', async () => {
    delete process.env.IMCODES_NODE_EXE_DIR;
    mockResolveServerRole.mockResolvedValue('owner');
    mockGetServerById.mockResolvedValue({ id: 'srv-1', user_id: 'owner-user', node_role: 'controlled' });
    mockResolveControlledMachineManagementAccess.mockResolvedValueOnce(null);
    const app = await buildTestApp();

    const denied = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });
    expect(denied.status).toBe(404);
    expect(mockRequestDaemonUpgrade).not.toHaveBeenCalled();

    mockResolveControlledMachineManagementAccess.mockResolvedValueOnce({ access_role: 'owner' });
    const allowed = await app.request('/api/server/srv-1/upgrade', { method: 'POST' });
    expect(allowed.status).toBe(200);
    expect(mockRequestDaemonUpgrade).toHaveBeenCalledTimes(1);
  });

  it('notifies daemon only after an authorized server delete succeeds', async () => {
    mockDeleteServer.mockResolvedValueOnce(true);
    const app = await buildTestApp();

    const res = await app.request('/api/server/srv-1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockDeleteServer).toHaveBeenCalledWith(expect.anything(), 'srv-1', 'user-1');
    expect(mockSendToDaemon).toHaveBeenCalledWith(JSON.stringify({ type: 'server.delete' }));
  });
});
