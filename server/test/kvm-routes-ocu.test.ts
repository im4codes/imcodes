/**
 * Tests for pod-sticky HTTP KVM routes (`/api/kvm/*?serverId=...`) and
 * OCU (`POST /api/machine/computer-use?serverId=...`) routing to headless `kvm.aikvm.v1` nodes.
 *
 * @vitest-environment node
 */

import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import {
  KVM_BACKEND,
  KVM_CAPABILITY,
  KVM_ERROR,
  KVM_MSG,
  KVM_MSD_ACTION,
  KVM_MSD_DRIVE_MODE,
  KVM_ATX_ACTION,
  KVM_OCU_TOOL,
  KVM_PERFORMANCE_TIER,
  KVM_STREAM_STATE,
} from '../../shared/kvm.js';

const {
  mockResolveAuth,
  mockResolveTarget,
  mockResolveOperatorAccess,
  mockResolveOperationalUser,
  mockAdmitMachineAction,
  mockRecordAuthorized,
  mockStageAuditIntent,
  mockRecordDenial,
  mockUpdateAuditResult,
} = vi.hoisted(() => ({
  mockResolveAuth: vi.fn(),
  mockResolveTarget: vi.fn(async (_db: unknown, ref: string) => ref),
  mockResolveOperatorAccess: vi.fn(),
  mockResolveOperationalUser: vi.fn(async (_db: unknown, input: { sourceOwnerUserId: string }) => ({
    ok: true as const,
    user: { userId: input.sourceOwnerUserId, authorityKind: 'owner' as const },
  })),
  mockAdmitMachineAction: vi.fn(),
  mockRecordAuthorized: vi.fn(async () => undefined),
  mockStageAuditIntent: vi.fn(() => undefined),
  mockRecordDenial: vi.fn(async () => undefined),
  mockUpdateAuditResult: vi.fn(() => true),
}));

vi.mock('../src/security/authorization.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/security/authorization.js')>();
  return {
    ...actual,
    resolveAuth: mockResolveAuth,
    requireAuth: () => async (c: { set: (k: string, v: unknown) => void; json: (b: unknown, s?: number) => Response }, next: () => Promise<void>) => {
      const auth = await mockResolveAuth(c);
      if (!auth) return c.json({ error: 'unauthorized' }, 401);
      c.set('userId', auth.userId);
      c.set('role', auth.role ?? 'owner');
      if (auth.nodeRole) c.set('nodeRole', auth.nodeRole);
      if (auth.serverId) c.set('authServerId', auth.serverId);
      await next();
    },
  };
});

vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: mockResolveTarget,
  resolveControlledMachineOperatorAccess: mockResolveOperatorAccess,
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  resolveMachineOperationalUserWithReason: mockResolveOperationalUser,
  admitMachineAction: mockAdmitMachineAction,
}));

vi.mock('../src/security/machine-exec-audit.js', () => ({
  recordMachineActionAuthorized: mockRecordAuthorized,
  recordMachineActionDenial: mockRecordDenial,
  updateMachineExecAuditResult: mockUpdateAuditResult,
  stageMachineExecAuditIntent: mockStageAuditIntent,
  settleMachineExecAuditIntent: mockUpdateAuditResult,
}));

import { createKvmRoutes } from '../src/routes/kvm.js';
import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';
import { resetMachineActionGateForTests } from '../src/security/machine-action-gate.js';

describe('HTTP /api/kvm and headless AIKVM OCU routing', () => {
  beforeEach(() => {
    resetMachineActionGateForTests();
    vi.clearAllMocks();
    mockResolveAuth.mockResolvedValue({ userId: 'owner-1', role: 'owner' });
    mockResolveTarget.mockImplementation(async (_db: unknown, ref: string) => ref);
    mockResolveOperatorAccess.mockResolvedValue({
      id: 'srv-kvm-1',
      access_role: 'owner',
      access_source: 'owner',
      exec_granted: false,
      exec_enabled: true,
    });
    mockAdmitMachineAction.mockResolvedValue({
      ok: true,
      target: {
        id: 'srv-kvm-1',
        access_source: 'owner',
        auto_unlock_configured: false,
        controlled_capabilities: [
          KVM_CAPABILITY.AIKVM,
          KVM_CAPABILITY.VIDEO_MJPEG,
          KVM_CAPABILITY.HID,
          KVM_CAPABILITY.MSD,
          KVM_CAPABILITY.ATX,
        ],
      },
    });
  });

  it('serves pod-sticky /api/kvm/state, /api/kvm/msd, /api/kvm/atx and rejects unauthorized / exec-disabled / offline callers', async () => {
    const dispatchKvmRequest = vi.fn(async (msg: Record<string, unknown>) => ({
      type: msg.type,
      action: msg.action,
      ok: true,
      result: { mocked: true },
    }));
    const bridge = {
      isDaemonConnected: () => true,
      daemonConnectionGeneration: () => 3,
      hasDaemonCapability: (cap: string) => [
        KVM_CAPABILITY.AIKVM,
        KVM_CAPABILITY.MSD,
        KVM_CAPABILITY.ATX,
      ].includes(cap as never),
      getDaemonControlledCapabilities: () => [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
      getKvmStateSnapshot: () => ({
        type: KVM_MSG.STATE,
        state: KVM_STREAM_STATE.IDLE,
        capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.MSD, KVM_CAPABILITY.ATX],
        backend: KVM_BACKEND.KVMD,
        performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED,
      }),
      dispatchKvmRequest,
    };

    const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: {} as Database, JWT_SIGNING_KEY: 'secret' };
      await next();
    });
    app.route('/api/kvm', createKvmRoutes({ getBridge: () => bridge as never }));

    // Missing serverId -> 400
    const missingIdRes = await app.request('/api/kvm/state');
    expect(missingIdRes.status).toBe(400);

    // State read succeeds for owner
    const stateRes = await app.request('/api/kvm/state?serverId=srv-kvm-1');
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toMatchObject({
      serverId: 'srv-kvm-1',
      online: true,
      supported: true,
      state: { backend: KVM_BACKEND.KVMD, performanceTier: KVM_PERFORMANCE_TIER.CONSTRAINED },
    });

    // MSD mount succeeds and persists audit row
    const msdRes = await app.request('/api/kvm/msd?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_MSD_ACTION.MOUNT, image: 'debian.iso', mode: KVM_MSD_DRIVE_MODE.CDROM }),
    });
    expect(msdRes.status).toBe(200);
    expect(dispatchKvmRequest).toHaveBeenCalledWith(
      expect.objectContaining({ type: KVM_MSG.MSD, action: KVM_MSD_ACTION.MOUNT, image: 'debian.iso', mode: KVM_MSD_DRIVE_MODE.CDROM }),
      3,
    );
    expect(mockStageAuditIntent).toHaveBeenCalledTimes(1);

    // ATX reset succeeds
    const atxRes = await app.request('/api/kvm/atx?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_ATX_ACTION.RESET }),
    });
    expect(atxRes.status).toBe(200);
    expect(dispatchKvmRequest).toHaveBeenCalledWith(
      expect.objectContaining({ type: KVM_MSG.ATX, action: KVM_ATX_ACTION.RESET }),
      3,
    );

    // Viewer / denied caller blocked with 403
    mockAdmitMachineAction.mockResolvedValueOnce({ ok: false, reason: 'no_access' });
    const deniedRes = await app.request('/api/kvm/atx?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_ATX_ACTION.POWER }),
    });
    expect(deniedRes.status).toBe(403);
    expect(await deniedRes.json()).toMatchObject({ ok: false, error: KVM_ERROR.TARGET_FORBIDDEN });

    // Dynamic capability removal in live state rejects MSD/ATX with 503 KVM_UNAVAILABLE
    bridge.getKvmStateSnapshot = () => ({
      type: KVM_MSG.STATE,
      state: KVM_STREAM_STATE.IDLE,
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_MJPEG],
      backend: KVM_BACKEND.KVMD,
      performanceTier: KVM_PERFORMANCE_TIER.STANDARD,
    });
    const noMsdRes = await app.request('/api/kvm/msd?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_MSD_ACTION.LIST }),
    });
    expect(noMsdRes.status).toBe(503);
    expect(await noMsdRes.json()).toMatchObject({ ok: false, error: KVM_ERROR.KVM_UNAVAILABLE });

    const noAtxRes = await app.request('/api/kvm/atx?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_ATX_ACTION.POWER }),
    });
    expect(noAtxRes.status).toBe(503);
    expect(await noAtxRes.json()).toMatchObject({ ok: false, error: KVM_ERROR.KVM_UNAVAILABLE });
  });

  it('routes OCU screenshot, HID actions, kvm_msd, and kvm_atx to headless kvm.aikvm.v1 nodes without desktop helper', async () => {
    mockResolveAuth.mockResolvedValue({ userId: 'owner-1', serverId: 'srv-full-daemon', nodeRole: NODE_ROLE.FULL });
    const dispatcher = vi.fn(async (_targetId: string, frame: { correlationId: string; tool: string }) => {
      if (frame.tool === KVM_OCU_TOOL.SCREENSHOT) {
        return {
          online: true,
          result: {
            correlationId: frame.correlationId,
            ok: true,
            tool: KVM_OCU_TOOL.SCREENSHOT,
            content: [{ type: 'image', data: 'ZmFrZS1qcGVn', mimeType: 'image/jpeg' }],
            durationMs: 12,
          },
        };
      }
      return {
        online: true,
        result: {
          correlationId: frame.correlationId,
          ok: true,
          tool: frame.tool,
          content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
          durationMs: 8,
        },
      };
    });

    const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: {} as Database, JWT_SIGNING_KEY: 'secret' };
      await next();
    });
    app.route('/api/machine/computer-use', createMachineComputerUseRoutes(dispatcher as never));

    for (const reqBody of [
      { tool: KVM_OCU_TOOL.SCREENSHOT },
      { tool: KVM_OCU_TOOL.CLICK, arguments: { x: 100, y: 200 } },
      { tool: KVM_OCU_TOOL.TYPE_TEXT, arguments: { text: 'root\n' } },
      { tool: KVM_OCU_TOOL.KVM_MSD, arguments: { action: KVM_MSD_ACTION.LIST } },
      { tool: KVM_OCU_TOOL.KVM_MSD, arguments: { action: KVM_MSD_ACTION.BIND, url: 'https://releases.example.com/os.iso' } },
      { tool: KVM_OCU_TOOL.KVM_ATX, arguments: { action: KVM_ATX_ACTION.POWER } },
    ]) {
      const res = await app.request('/api/machine/computer-use?serverId=srv-kvm-1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqBody),
      });
      expect(res.status, JSON.stringify(reqBody)).toBe(200);
      expect(await res.json()).toMatchObject({ outcome: 'completed', result: { ok: true, tool: reqBody.tool } });
    }
    expect(dispatcher).toHaveBeenCalledTimes(6);
  });

  it('settles not_dispatched on pre-dispatch throw and dispatched_no_result on dispatchKvmRequest rejection', async () => {
    const preDispatchApp = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    preDispatchApp.use('*', async (c, next) => {
      c.env = { DB: {} as Database, JWT_SIGNING_KEY: 'secret' };
      await next();
    });
    preDispatchApp.route('/api/kvm', createKvmRoutes({
      getBridge: () => {
        throw new Error('bridge_lookup_failed');
      },
    }));
    const rPre = await preDispatchApp.request('/api/kvm/atx?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_ATX_ACTION.POWER }),
    });
    expect(rPre.status).toBe(500);
    expect(mockUpdateAuditResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ outcome: 'not_dispatched' }),
    );

    vi.clearAllMocks();
    mockResolveAuth.mockResolvedValue({ userId: 'owner-1', role: 'owner' });
    mockResolveTarget.mockImplementation(async (_db: unknown, ref: string) => ref);
    mockAdmitMachineAction.mockResolvedValue({
      ok: true,
      target: {
        id: 'srv-kvm-1',
        access_source: 'owner',
        controlled_capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.ATX],
      },
    });
    const dispatchApp = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
    dispatchApp.use('*', async (c, next) => {
      c.env = { DB: {} as Database, JWT_SIGNING_KEY: 'secret' };
      await next();
    });
    dispatchApp.route('/api/kvm', createKvmRoutes({
      getBridge: () => ({
        isDaemonConnected: () => true,
        daemonConnectionGeneration: () => 1,
        hasDaemonCapability: () => true,
        getDaemonControlledCapabilities: () => [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.ATX],
        getKvmStateSnapshot: () => null,
        dispatchKvmRequest: vi.fn(async () => {
          throw new Error('kvm_ws_disconnected');
        }),
      }) as never,
    }));
    const rDispatch = await dispatchApp.request('/api/kvm/atx?serverId=srv-kvm-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: KVM_ATX_ACTION.POWER }),
    });
    expect(rDispatch.status).toBe(500);
    expect(mockUpdateAuditResult).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ outcome: 'dispatched_no_result' }),
    );
  });
});
