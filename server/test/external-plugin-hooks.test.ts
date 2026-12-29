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
    mockInspectQr.mockResolvedValue({ ok: false, status: 404, error: 'invalid_qr_session', sessionMissing: true });
    mockConfirmQr.mockResolvedValue({ ok: false, status: 404, error: 'invalid_qr_session', sessionMissing: true });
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

    // 6. Plugin returning its own legal correlationId CANNOT override server-generated correlationId.
    mockRequestDaemonRebalance.mockReset();
    let seenClientRequestId: string | undefined;
    __setLoadedEnterpriseServerPluginForTests(makePlugin({
      dispatchExternalComputerUse: vi.fn(async (_db, _target, frame) => {
        seenClientRequestId = frame.clientRequestId;
        return {
          handled: true,
          online: true,
          result: {
            correlationId: 'external-1234',
            ok: true,
            tool: 'screenshot',
            content: [{ type: 'text' as const, text: 'ok' }],
            durationMs: 7,
          } as unknown as {
            ok: boolean;
            tool: string;
            content: Array<{ type: 'text' | 'image'; text?: string; data?: string; mimeType?: string }>;
            durationMs: number;
          },
        };
      }),
    }));
    const rSpoof = await (await post()).json() as { outcome: string; result?: { correlationId?: string } };
    expect(rSpoof.outcome).toBe('completed');
    expect(seenClientRequestId).toBeTruthy();
    expect(rSpoof.result?.correlationId).toBe(seenClientRequestId);
    expect(rSpoof.result?.correlationId).not.toBe('external-1234');
    expect(mockRequestDaemonRebalance).not.toHaveBeenCalled();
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

    // 2. Native session exists but wrong secret or revoked target -> MUST NOT invoke plugin.
    mockInspectQr.mockResolvedValueOnce({ ok: false, status: 404, error: 'invalid_qr_session' });
    const wrongSecretInspect = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(wrongSecretInspect.status).toBe(404);
    expect(await wrongSecretInspect.json()).toEqual({ error: 'invalid_qr_session' });
    expect(inspectSpy).not.toHaveBeenCalled();

    mockInspectQr.mockResolvedValueOnce({ ok: false, status: 404, error: 'target_device_not_found' });
    const revokedInspect = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(revokedInspect.status).toBe(404);
    expect(await revokedInspect.json()).toEqual({ error: 'target_device_not_found' });
    expect(inspectSpy).not.toHaveBeenCalled();

    mockConfirmQr.mockResolvedValueOnce({ ok: false, status: 404, error: 'invalid_qr_session' });
    const wrongSecretConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(wrongSecretConfirm.status).toBe(404);
    expect(await wrongSecretConfirm.json()).toEqual({ error: 'invalid_qr_session' });
    expect(confirmSpy).not.toHaveBeenCalled();

    mockConfirmQr.mockResolvedValueOnce({ ok: false, status: 404, error: 'target_device_not_found' });
    const revokedConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(revokedConfirm.status).toBe(404);
    expect(await revokedConfirm.json()).toEqual({ error: 'target_device_not_found' });
    expect(confirmSpy).not.toHaveBeenCalled();

    // 2b. True missing row + handled: false -> original 404 without leaking internal sessionMissing flag.
    inspectSpy.mockResolvedValueOnce({ handled: false });
    const missRes = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(missRes.status).toBe(404);
    expect(await missRes.json()).toEqual({ error: 'invalid_qr_session' });

    confirmSpy.mockResolvedValueOnce({ handled: false });
    const missConfirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(missConfirm.status).toBe(404);
    expect(await missConfirm.json()).toEqual({ error: 'invalid_qr_session' });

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

    // 7. Thrown HTTP status/error or status/code errors preserve exact 400–599 integer statuses (incl. 422 and 504).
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

    inspectSpy.mockRejectedValueOnce(Object.assign(new Error('bad'), { status: 422, code: 'invalid_claim' }));
    const err422Inspect = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(err422Inspect.status).toBe(422);
    expect(await err422Inspect.json()).toEqual({ error: 'invalid_claim' });

    confirmSpy.mockRejectedValueOnce(Object.assign(new Error('timeout'), { status: 504, error: 'deadline' }));
    const err504Confirm = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(err504Confirm.status).toBe(504);
    expect(await err504Confirm.json()).toEqual({ error: 'deadline' });

    // Non-4xx/5xx or non-integer statuses fall through to unhandled 500 without leaking raw message.
    inspectSpy.mockRejectedValueOnce(Object.assign(new Error('secret stack'), { status: 302, error: 'redirect' }));
    const err302 = await app.request(`/api/qr-auth/inspect?s=${sessionId}&t=${qrSecret}`, {}, env);
    expect(err302.status).toBe(500);
    expect(await err302.text()).not.toContain('secret stack');

    confirmSpy.mockRejectedValueOnce(Object.assign(new Error('secret stack'), { status: 422.5, code: 'bad_float' }));
    const errFloat = await app.request('/api/qr-auth/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, qrSecret }),
    }, env);
    expect(errFloat.status).toBe(500);
    expect(await errFloat.text()).not.toContain('secret stack');
  });

  it('real inspectQrAuthSession/confirmQrAuthSession set sessionMissing only when the row does not exist', async () => {
    const actual = await vi.importActual<typeof import('../src/services/qr-auth.js')>('../src/services/qr-auth.js');
    const { sha256Hex } = await import('../src/security/crypto.js');
    const sessionId = '0123456789abcdef0123456789abcdef';
    const goodSecret = 'real_secret_0123456789abcdef012345';
    const badSecret = 'wrong_secret_0123456789abcdef01234';
    let sessionRow: Record<string, unknown> | null = null;
    let serverRow: Record<string, unknown> | null = null;

    const realDb = {
      queryOne: async (sql: string) => {
        const s = sql.toLowerCase();
        if (s.includes('from qr_auth_sessions')) return sessionRow;
        if (s.includes('from servers')) return serverRow;
        if (s.includes('from users')) return { status: 'active', sessions_valid_after: 0 };
        return null;
      },
      query: async () => [],
      execute: async () => ({ changes: 0 }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(realDb),
    } as unknown as Database;

    // 1. Missing row -> sessionMissing: true
    const missInspect = await actual.inspectQrAuthSession(realDb, { sessionId, qrSecret: goodSecret, userId: 'u1' });
    expect(missInspect).toEqual({ ok: false, status: 404, error: 'invalid_qr_session', sessionMissing: true });
    const missConfirm = await actual.confirmQrAuthSession(realDb, { sessionId, qrSecret: goodSecret, userId: 'u1', ip: '127.0.0.1' });
    expect(missConfirm).toEqual({ ok: false, status: 404, error: 'invalid_qr_session', sessionMissing: true });

    // 2. Existing row + wrong secret -> NO sessionMissing
    sessionRow = {
      id: sessionId,
      secret_hash: sha256Hex(goodSecret),
      poll_secret_hash: sha256Hex('poll'),
      mode: QR_AUTH_MODE.CLAIM_ONLY,
      target_server_id: 'srv_revoked',
      expected_claim_state: SERVER_CLAIM_STATE.UNCLAIMED,
      status: QR_AUTH_STATUS.PENDING,
      claimed_by_user_id: null,
      claimed_team_id: null,
      device_label: null,
      login_exchange_hash: null,
      expires_at: Date.now() + 60_000,
      confirmed_at: null,
      consumed_at: null,
      exchanged_at: null,
    };
    const badInspect = await actual.inspectQrAuthSession(realDb, { sessionId, qrSecret: badSecret, userId: 'u1' });
    expect(badInspect).toEqual({ ok: false, status: 404, error: 'invalid_qr_session' });
    expect('sessionMissing' in badInspect).toBe(false);
    const badConfirm = await actual.confirmQrAuthSession(realDb, { sessionId, qrSecret: badSecret, userId: 'u1', ip: '127.0.0.1' });
    expect(badConfirm).toEqual({ ok: false, status: 404, error: 'invalid_qr_session' });
    expect('sessionMissing' in badConfirm).toBe(false);

    // 3. Existing row + valid secret + revoked target server -> target_device_not_found, NO sessionMissing
    serverRow = {
      id: 'srv_revoked',
      user_id: 'u1',
      team_id: null,
      name: 'Old',
      display_name: null,
      node_role: NODE_ROLE.CONTROLLED,
      node_id: null,
      claim_state: SERVER_CLAIM_STATE.UNCLAIMED,
      revoked_at: Date.now() - 1000,
    };
    const revInspect = await actual.inspectQrAuthSession(realDb, { sessionId, qrSecret: goodSecret, userId: 'u1' });
    expect(revInspect).toEqual({ ok: false, status: 404, error: 'target_device_not_found' });
    expect('sessionMissing' in revInspect).toBe(false);
    const revConfirm = await actual.confirmQrAuthSession(realDb, { sessionId, qrSecret: goodSecret, userId: 'u1', ip: '127.0.0.1' });
    expect(revConfirm).toEqual({ ok: false, status: 404, error: 'target_device_not_found' });
    expect('sessionMissing' in revConfirm).toBe(false);
  });
});
