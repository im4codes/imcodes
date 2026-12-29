import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import type { EnterpriseServerPlugin } from '../src/enterprise-contract.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { QR_AUTH_MODE, QR_AUTH_STATUS, SERVER_CLAIM_STATE } from '../../shared/anonymous-qr-auth.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { COMPUTER_USE_HTTP_REASON } from '../../shared/computer-use.js';

const {
  mockResolveAuth,
  mockResolveTarget,
  mockGateMachineAction,
  mockRequestDaemonRebalance,
  mockInspectQr,
  mockConfirmQr,
} = vi.hoisted(() => ({
  mockResolveAuth: vi.fn(),
  mockResolveTarget: vi.fn(async (_db: unknown, ref: string) => ref),
  mockGateMachineAction: vi.fn(),
  mockRequestDaemonRebalance: vi.fn(),
  mockInspectQr: vi.fn(),
  mockConfirmQr: vi.fn(),
}));

vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: mockResolveAuth,
  requireAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-ext-1');
    c.set('role', 'user');
    await next();
  },
}));

vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: mockResolveTarget,
}));

vi.mock('../src/security/machine-action-gate.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/security/machine-action-gate.js')>();
  return {
    ...orig,
    gateMachineAction: mockGateMachineAction,
  };
});

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      isDaemonConnected: () => false,
      daemonConnectionGeneration: () => 1,
      trySendComputerUse: () => 'offline',
    }),
    broadcastToUserBrowsers: vi.fn(() => 0),
  },
}));

vi.mock('../src/ws/daemon-pod-rebalance.js', () => ({
  daemonPodRebalancer: {
    requestDaemonRebalance: mockRequestDaemonRebalance,
  },
  setDefaultSupervisionDefaultsPushHandler: vi.fn(),
}));

vi.mock('../src/services/qr-auth.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/services/qr-auth.js')>();
  return {
    ...orig,
    inspectQrAuthSession: mockInspectQr,
    confirmQrAuthSession: mockConfirmQr,
  };
});

import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';
import { qrAuthRoutes } from '../src/routes/qr-auth.js';

function makePlugin(overrides: Partial<EnterpriseServerPlugin>): EnterpriseServerPlugin {
  return {
    name: 'test-external-hooks',
    schemaCompat: { supportedVersion: 1 },
    registerRoutes: () => {},
    ...overrides,
  };
}

describe('Neutral optional plugin fallback hooks', () => {
  const fakeDb = {
    queryOne: async () => null,
    query: async () => [],
    execute: async () => ({ changes: 0 }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(fakeDb),
  } as unknown as Database;

  const env = {
    DB: fakeDb,
    JWT_SIGNING_KEY: 'ext-plugin-hooks-test-jwt-signing-key-32bytes',
    SERVER_URL: 'https://app.example.com',
  } as unknown as Env;

  beforeEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    mockRequestDaemonRebalance.mockReset();
    mockResolveAuth.mockResolvedValue({
      userId: 'user-ext-1',
      serverId: 'srv-source',
      nodeRole: NODE_ROLE.FULL,
    });
    mockGateMachineAction.mockResolvedValue({
      ok: true,
      admission: {
        target: {
          id: 'srv-ext-target',
          user_id: 'user-ext-1',
          controlled_capabilities: [],
          access_source: 'owner',
        },
      },
    });
    mockInspectQr.mockResolvedValue({ ok: false, status: 404, error: 'qr_session_not_found' });
    mockConfirmQr.mockResolvedValue({ ok: false, status: 404, error: 'qr_session_not_found' });
  });

  afterEach(() => {
    __setLoadedEnterpriseServerPluginForTests(null);
    vi.restoreAllMocks();
  });

  it('dispatchExternalComputerUse falls back cleanly when disconnected and skips rebalance when handled', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/computer-use', createMachineComputerUseRoutes());

    const post = () => app.request('/api/computer-use?serverId=srv-ext-target', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'screenshot', arguments: {} }),
    }, env);

    // 1. No plugin loaded -> triggers default pod rebalance and returns not_dispatched.
    const rNone = await (await post()).json() as Record<string, unknown>;
    expect(rNone.outcome).toBe('not_dispatched');
    expect(rNone.reason).toBe(COMPUTER_USE_HTTP_REASON.TARGET_UNAVAILABLE);
    expect(mockRequestDaemonRebalance).toHaveBeenCalledTimes(1);

    // 2. Plugin returns handled: false -> falls back to pod rebalance.
    mockRequestDaemonRebalance.mockReset();
    __setLoadedEnterpriseServerPluginForTests(makePlugin({
      dispatchExternalComputerUse: vi.fn(async () => ({ handled: false, online: false })),
    }));
    const rPass = await (await post()).json() as Record<string, unknown>;
    expect(rPass.outcome).toBe('not_dispatched');
    expect(mockRequestDaemonRebalance).toHaveBeenCalledTimes(1);

    // 3. Plugin returns handled: true, online: true -> attaches correlationId, skips rebalance, validates result.
    mockRequestDaemonRebalance.mockReset();
    const dispatchSpy = vi.fn(async () => ({
      handled: true,
      online: true,
      result: {
        ok: true,
        tool: 'screenshot',
        content: [{ type: 'text' as const, text: 'ok' }],
        durationMs: 12,
      },
    }));
    __setLoadedEnterpriseServerPluginForTests(makePlugin({ dispatchExternalComputerUse: dispatchSpy }));
    const rHandled = await (await post()).json() as { outcome: string; result?: { ok: boolean; correlationId?: string; tool: string } };
    expect(rHandled.outcome).toBe('completed');
    expect(rHandled.result?.ok).toBe(true);
    expect(rHandled.result?.tool).toBe('screenshot');
    expect(typeof rHandled.result?.correlationId).toBe('string');
    expect(mockRequestDaemonRebalance).not.toHaveBeenCalled();
    expect(dispatchSpy).toHaveBeenCalledWith(
      fakeDb,
      'srv-ext-target',
      expect.objectContaining({
        tool: 'screenshot',
        userId: 'user-ext-1',
        sourceServerId: 'srv-source',
        isDaemon: true,
        clientRequestId: rHandled.result?.correlationId,
      }),
      expect.any(Number),
    );

    // 4. Plugin returns handled: true, online: false -> skips rebalance, reports not_dispatched.
    mockRequestDaemonRebalance.mockReset();
    __setLoadedEnterpriseServerPluginForTests(makePlugin({
      dispatchExternalComputerUse: vi.fn(async () => ({ handled: true, online: false })),
    }));
    const rOffline = await (await post()).json() as Record<string, unknown>;
    expect(rOffline.outcome).toBe('not_dispatched');
    expect(mockRequestDaemonRebalance).not.toHaveBeenCalled();

    // 5. Plugin returns invalid result shape -> rejected as invalid_result.
    __setLoadedEnterpriseServerPluginForTests(makePlugin({
      dispatchExternalComputerUse: vi.fn(async () => ({
        handled: true,
        online: true,
        result: { ok: true, tool: 'screenshot', content: [], durationMs: -5 },
      })),
    }));
    const rBad = await (await post()).json() as Record<string, unknown>;
    expect(rBad.outcome).toBe('dispatched_no_result');
    expect(rBad.reason).toBe(COMPUTER_USE_HTTP_REASON.INVALID_RESULT);
  });

  it('inspectExternalQrClaim and confirmExternalQrClaim fall back on 404 with exact wire shapes', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/qr-auth', qrAuthRoutes);

    const sessionId = 'qr_ext_session_012345';
    const qrSecret = 'ext_secret_0123456789abcdef012345';

    // 1. Native session hit takes precedence over plugin.
    const inspectSpy = vi.fn();
    const confirmSpy = vi.fn();
    __setLoadedEnterpriseServerPluginForTests(makePlugin({
      inspectExternalQrClaim: inspectSpy,
      confirmExternalQrClaim: confirmSpy,
    }));
    mockInspectQr.mockResolvedValueOnce({
      ok: true,
      sessionId,
      mode: QR_AUTH_MODE.CLAIM_ONLY,
      status: QR_AUTH_STATUS.PENDING,
      expiresAt: 999999,
      device: null,
      teams: [],
    });
    const nativeRes = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(nativeRes.status).toBe(200);
    expect(inspectSpy).not.toHaveBeenCalled();

    // 2. Native 404 + handled: false -> original 404.
    inspectSpy.mockResolvedValueOnce({ handled: false });
    const missRes = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(missRes.status).toBe(404);
    expect(await missRes.json()).toEqual({ error: 'qr_session_not_found' });

    // 3. Native 404 + valid pending claim -> exact QrAuthInspectResponse shape.
    inspectSpy.mockResolvedValueOnce({
      handled: true,
      claim: {
        claimId: 'ext-claim-1',
        deviceLabel: 'Lab Device',
        platform: 'linux',
        status: QR_AUTH_STATUS.PENDING,
        expiresAt: 1_900_000_000_000,
      },
    });
    const okInspect = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(okInspect.status).toBe(200);
    expect(await okInspect.json()).toEqual({
      ok: true,
      sessionId: 'ext-claim-1',
      mode: QR_AUTH_MODE.CLAIM_ONLY,
      status: QR_AUTH_STATUS.PENDING,
      expiresAt: 1_900_000_000_000,
      device: {
        serverId: 'ext-claim-1',
        nodeId: null,
        nodeRole: NODE_ROLE.CONTROLLED,
        os: 'linux',
        arch: null,
        name: 'Lab Device',
        claimState: SERVER_CLAIM_STATE.UNCLAIMED,
      },
      teams: [],
    });

    // 4. Non-pending claim statuses map to 410 / 409.
    inspectSpy.mockResolvedValueOnce({
      handled: true,
      claim: { claimId: 'ext-claim-1', status: QR_AUTH_STATUS.EXPIRED },
    });
    expect((await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env)).status).toBe(410);
    inspectSpy.mockResolvedValueOnce({
      handled: true,
      claim: { claimId: 'ext-claim-1', status: QR_AUTH_STATUS.CONSUMED },
    });
    expect((await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env)).status).toBe(409);

    // 5. Confirm happy path returns exact ConfirmQrAuthResponse shape.
    confirmSpy.mockResolvedValueOnce({
      handled: true,
      result: {
        ok: true,
        deviceId: 'dev-1',
        controlledNodeId: '1234567890',
        controlledServerId: 'srv-controlled-1',
      },
    });
    const okConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(okConfirm.status).toBe(200);
    expect(await okConfirm.json()).toEqual({
      ok: true,
      claimed: true,
      serverId: 'srv-controlled-1',
      nodeId: '1234567890',
      teamId: null,
      mode: QR_AUTH_MODE.CLAIM_ONLY,
    });
    expect(confirmSpy).toHaveBeenCalledWith(fakeDb, 'user-ext-1', sessionId, qrSecret, 'https://app.example.com');

    // 6. Confirm handled: true, ok: false -> 409 claim_failed.
    confirmSpy.mockResolvedValueOnce({ handled: true, result: { ok: false } });
    const failConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(failConfirm.status).toBe(409);
    expect(await failConfirm.json()).toEqual({ error: 'claim_failed' });

    // 7. Thrown HTTP status/error or status/code errors propagate cleanly.
    inspectSpy.mockRejectedValueOnce(Object.assign(new Error('nope'), { status: 403, error: 'claim_forbidden' }));
    const errInspect = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(errInspect.status).toBe(403);
    expect(await errInspect.json()).toEqual({ error: 'claim_forbidden' });

    confirmSpy.mockRejectedValueOnce(Object.assign(new Error('dup'), { status: 409, code: 'already_claimed' }));
    const errConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(errConfirm.status).toBe(409);
    expect(await errConfirm.json()).toEqual({ error: 'already_claimed' });
  });
});
