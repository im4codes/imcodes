import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '../../shared/controlled-node-auto-unlock.js';
import { PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP, REMOTE_DESKTOP_ALERT_PREFIX } from '../../shared/push-notifications.js';
import type { Database } from '../src/db/client.js';

const {
  mockResolveAuth,
  mockResolveTarget,
  mockGateMachineAction,
  mockAdmitMachineAction,
  mockIsHostCliControlAutoUnlockEnabled,
  mockNotifyMcpAutoUnlock,
  mockRecordAuthorized,
  mockStageAuditIntent,
  mockRecordDenial,
  mockUpdateAuditResult,
  mockLogAudit,
} = vi.hoisted(() => ({
  mockResolveAuth: vi.fn(async () => ({ userId: 'owner_1', serverId: 'srv_source_1', nodeRole: NODE_ROLE.FULL })),
  mockResolveTarget: vi.fn(async (_db: unknown, ref: string) => ref),
  mockGateMachineAction: vi.fn(),
  mockAdmitMachineAction: vi.fn(),
  mockIsHostCliControlAutoUnlockEnabled: vi.fn(),
  mockNotifyMcpAutoUnlock: vi.fn(async () => true),
  mockRecordAuthorized: vi.fn(async () => undefined),
  mockStageAuditIntent: vi.fn(() => undefined),
  mockRecordDenial: vi.fn(async () => undefined),
  mockUpdateAuditResult: vi.fn(() => true),
  mockLogAudit: vi.fn(async () => undefined),
}));

vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: mockResolveAuth,
}));

vi.mock('../src/share/machine-access.js', () => ({
  resolveMachineTargetServerId: mockResolveTarget,
}));

vi.mock('../src/share/shared-machine-authority.js', () => ({
  admitMachineAction: mockAdmitMachineAction,
}));

vi.mock('../src/security/machine-action-gate.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/security/machine-action-gate.js')>();
  return {
    ...orig,
    gateMachineAction: mockGateMachineAction,
  };
});

vi.mock('../src/share/host-cli-control.js', () => ({
  isHostCliControlAutoUnlockEnabled: mockIsHostCliControlAutoUnlockEnabled,
}));

vi.mock('../src/services/remote-desktop-auto-unlock-notification.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/services/remote-desktop-auto-unlock-notification.js')>();
  return {
    ...orig,
    notifyMcpAutoUnlock: mockNotifyMcpAutoUnlock,
  };
});

vi.mock('../src/security/machine-exec-audit.js', () => ({
  recordMachineActionAuthorized: mockRecordAuthorized,
  recordMachineActionDenial: mockRecordDenial,
  updateMachineExecAuditResult: mockUpdateAuditResult,
  stageMachineExecAuditIntent: mockStageAuditIntent,
  settleMachineExecAuditIntent: mockUpdateAuditResult,
}));

vi.mock('../src/security/audit.js', () => ({
  logAudit: mockLogAudit,
}));

import { createMachineComputerUseRoutes } from '../src/routes/machine-computer-use.js';
import { notifyMcpAutoUnlock } from '../src/services/remote-desktop-auto-unlock-notification.js';
import logger from '../src/util/logger.js';
import { AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON } from '../../shared/shared-machine-authority.js';
import { REMOTE_DESKTOP_ACTOR_SOURCE } from '../../shared/remote-desktop-access.js';

function makeApp(mockDb: Database, dispatcher: ReturnType<typeof vi.fn>) {
  const app = new Hono<{ Bindings: { DB: Database; JWT_SIGNING_KEY: string } }>();
  app.use('*', async (c, next) => {
    c.env = { DB: mockDb, JWT_SIGNING_KEY: 'test-signing-key' };
    await next();
  });
  app.route('/', createMachineComputerUseRoutes(dispatcher as never));
  return app;
}

describe('POST /machine/computer-use unlock_screen triple gate & critical push', () => {
  let freshTargetRow: { auto_unlock_configured: boolean | null; controlled_capabilities: unknown } | null;
  let mockDb: Database;
  let dispatcher: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    freshTargetRow = {
      auto_unlock_configured: true,
      controlled_capabilities: [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
    };
    mockDb = {
      query: vi.fn(async () => []),
      queryOne: vi.fn(async () => freshTargetRow),
      execute: vi.fn(async () => ({ changes: 1 })),
    } as unknown as Database;
    dispatcher = vi.fn(async (_targetId: string, req: { correlationId: string }) => ({
      online: true,
      result: {
        correlationId: req.correlationId,
        ok: true,
        tool: 'unlock_screen',
        content: [{ type: 'text', text: JSON.stringify({ ok: true, unlocked: true, alreadyUnlocked: false }) }],
        durationMs: 120,
      },
    }));
    mockGateMachineAction.mockResolvedValue({
      ok: true,
      admission: {
        target: {
          access_source: 'owner',
          auto_unlock_configured: true,
          controlled_capabilities: [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
        },
      },
    });
    mockAdmitMachineAction.mockResolvedValue({
      ok: true,
      target: {
        access_source: 'owner',
        auto_unlock_configured: true,
        controlled_capabilities: [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
      },
    });
    mockIsHostCliControlAutoUnlockEnabled.mockResolvedValue(true);
  });

  it('rejects when Gate 1 (CLI control / group admission) denies', async () => {
    mockGateMachineAction.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'execute_not_granted',
      wireReason: 'target_forbidden',
    });
    const app = makeApp(mockDb, dispatcher);
    const res = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res.status).toBe(403);
    expect(dispatcher).not.toHaveBeenCalled();
  });

  it('rejects when Gate 2 (host cli_control_auto_unlock_enabled) is false (default off)', async () => {
    mockIsHostCliControlAutoUnlockEnabled.mockResolvedValueOnce(false);
    const app = makeApp(mockDb, dispatcher);
    const res = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res.status).toBe(403);
    expect(mockRecordDenial).toHaveBeenCalledTimes(1);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'machine.mcp_auto_unlock_denied',
      details: expect.objectContaining({ reason: 'host_auto_unlock_disabled' }),
    }), mockDb);
    expect(dispatcher).not.toHaveBeenCalled();
  });

  it('rejects participant delegated turns even when host auto-unlock is enabled', async () => {
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        delegatedActorUserId: 'participant_2',
        target: {
          access_source: 'team',
          auto_unlock_configured: true,
          controlled_capabilities: [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
        },
      },
    });
    const app = makeApp(mockDb, dispatcher);
    const res = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res.status).toBe(403);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'machine.mcp_auto_unlock_denied',
      details: expect.objectContaining({ reason: 'participant_turn_forbidden' }),
    }), mockDb);
    expect(dispatcher).not.toHaveBeenCalled();
  });

  it('rejects when Gate 3 target auto_unlock_configured or capability is missing', async () => {
    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          access_source: 'owner',
          auto_unlock_configured: false,
          controlled_capabilities: [CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY],
        },
      },
    });
    const app = makeApp(mockDb, dispatcher);
    const res1 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res1.status).toBe(403);

    mockGateMachineAction.mockResolvedValueOnce({
      ok: true,
      admission: {
        target: {
          access_source: 'owner',
          auto_unlock_configured: true,
          controlled_capabilities: [],
        },
      },
    });
    const res2 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res2.status).toBe(403);
    expect(dispatcher).not.toHaveBeenCalled();
  });

  it('enforces TOCTOU kill-switch recheck right before dispatch when host toggle or target capability is revoked', async () => {
    mockIsHostCliControlAutoUnlockEnabled
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const app = makeApp(mockDb, dispatcher);
    const res1 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res1.status).toBe(403);
    expect(mockUpdateAuditResult).toHaveBeenCalledWith(
      mockDb,
      expect.any(String),
      expect.objectContaining({ outcome: 'not_dispatched' }),
    );
    expect(dispatcher).not.toHaveBeenCalled();

    freshTargetRow = { auto_unlock_configured: false, controlled_capabilities: [] };
    const res2 = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(res2.status).toBe(403);
    expect(dispatcher).not.toHaveBeenCalled();
  });

  it('sends critical push notification ONLY when unlocked=true and alreadyUnlocked=false, never when alreadyUnlocked=true or failed', async () => {
    const app = makeApp(mockDb, dispatcher);

    const resOk = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(resOk.status).toBe(200);
    expect(mockNotifyMcpAutoUnlock).toHaveBeenCalledTimes(1);
    expect(mockLogAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'machine.mcp_auto_unlock',
      details: expect.objectContaining({ unlocked: true, alreadyUnlocked: false }),
    }), mockDb);

    vi.clearAllMocks();
    dispatcher.mockResolvedValueOnce({
      online: true,
      result: {
        correlationId: 'corr_idle',
        ok: true,
        tool: 'unlock_screen',
        content: [{ type: 'text', text: JSON.stringify({ ok: true, unlocked: false, alreadyUnlocked: true }) }],
        durationMs: 3,
      },
    });
    const resIdle = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(resIdle.status).toBe(200);
    expect(mockNotifyMcpAutoUnlock).not.toHaveBeenCalled();

    vi.clearAllMocks();
    dispatcher.mockResolvedValueOnce({
      online: true,
      result: {
        correlationId: 'corr_fail',
        ok: false,
        tool: 'unlock_screen',
        error: 'unlock_rate_limited',
        content: [],
        durationMs: 3,
      },
    });
    const resFail = await app.request('/?serverId=srv_target_1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
    });
    expect(resFail.status).toBe(200);
    expect(mockNotifyMcpAutoUnlock).not.toHaveBeenCalled();
  });

  it('notifyMcpAutoUnlock formats highest-priority alert payload targeting machine owner', async () => {
    const actualMod = await vi.importActual<typeof import('../src/services/remote-desktop-auto-unlock-notification.js')>(
      '../src/services/remote-desktop-auto-unlock-notification.js',
    );
    expect(typeof notifyMcpAutoUnlock).toBe('function');
    const dispatchPush = vi.fn(async () => undefined);
    const fakeDb = {
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users')) return { display_name: 'Alice', username: 'alice' };
        return { user_id: 'owner_1', name: 'Office-PC' };
      }),
    } as unknown as Database;

    const ok = await actualMod.notifyMcpAutoUnlock(
      fakeDb,
      {} as never,
      { targetServerId: 'srv_target_1', sourceServerId: 'srv_src_1', userId: 'owner_1' },
      { dispatchPush },
    );
    expect(ok).toBe(true);
    expect(dispatchPush).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'owner_1',
      serverId: 'srv_target_1',
      title: `${REMOTE_DESKTOP_ALERT_PREFIX}MCP 自动解锁`,
      body: expect.stringContaining('[🚨 最高安全警示] Office-PC'),
      type: PUSH_NOTIFICATION_TYPE_REMOTE_DESKTOP,
      data: expect.objectContaining({
        serverId: 'srv_target_1',
        sourceServerId: 'srv_src_1',
        trigger: 'mcp_unlock_screen',
      }),
    }), fakeDb, expect.anything());
  });

  it('never throws or leaks unhandled rejections when DB actor/server lookup fails in notifyRemoteDesktopAutoUnlock or notifyMcpAutoUnlock', async () => {
    const actualMod = await vi.importActual<typeof import('../src/services/remote-desktop-auto-unlock-notification.js')>(
      '../src/services/remote-desktop-auto-unlock-notification.js',
    );
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as never);
    try {
      const dispatchPush = vi.fn(async () => undefined);
      const failingUserDb = {
        queryOne: vi.fn(async (sql: string) => {
          if (sql.includes('FROM users')) throw new Error('actor lookup failed');
          return { user_id: 'owner_1', name: 'Office-PC' };
        }),
      } as unknown as Database;

      await expect(actualMod.notifyRemoteDesktopAutoUnlock(
        failingUserDb,
        {} as never,
        {
          serverId: 'srv_target_1',
          userId: 'owner_1',
          actor: { source: REMOTE_DESKTOP_ACTOR_SOURCE.ACCOUNT },
        },
        { dispatchPush },
      )).resolves.toBe(false);
      expect(dispatchPush).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      warnSpy.mockClear();
      await expect(actualMod.notifyMcpAutoUnlock(
        failingUserDb,
        {} as never,
        { targetServerId: 'srv_target_1', sourceServerId: 'srv_src_1', userId: 'owner_1' },
        { dispatchPush },
      )).resolves.toBe(false);
      expect(dispatchPush).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('settles durable machine_exec_audit rows on post-authorize admit recheck failure, dispatcher throw, invalid result, and logs update failures', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as never);
    try {
      const app = makeApp(mockDb, dispatcher);

      // 1. admitMachineAction recheck rejects with turn_authority_invalidated -> settles not_dispatched + denial + preserves header
      mockAdmitMachineAction.mockResolvedValueOnce({ ok: false, reason: 'turn_authority_invalidated' });
      const resRecheck = await app.request('/?serverId=srv_target_1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
      });
      expect(resRecheck.status).toBe(403);
      expect(resRecheck.headers.get(AUTHORITY_DENIAL_HEADER)).toBe(TURN_AUTHORITY_INVALIDATED_REASON);
      expect(mockUpdateAuditResult).toHaveBeenCalledWith(
        mockDb,
        expect.any(String),
        expect.objectContaining({ outcome: 'not_dispatched' }),
      );
      expect(mockRecordDenial).toHaveBeenCalledWith(mockDb, expect.objectContaining({
        reason: 'turn_authority_invalidated',
      }));
      expect(dispatcher).not.toHaveBeenCalled();

      // 2. dispatcher throws -> settles dispatched_no_result (never stays authorized)
      vi.clearAllMocks();
      dispatcher.mockRejectedValueOnce(new Error('ws_send_kaboom'));
      const resThrow = await app.request('/?serverId=srv_target_1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
      });
      expect(resThrow.status).toBe(200);
      expect(await resThrow.json()).toMatchObject({ outcome: 'dispatched_no_result', reason: 'invalid_result' });
      expect(mockUpdateAuditResult).toHaveBeenCalledWith(
        mockDb,
        expect.any(String),
        expect.objectContaining({ outcome: 'dispatched_no_result' }),
      );
      expect(mockNotifyMcpAutoUnlock).not.toHaveBeenCalled();

      // 3. dispatcher returns malformed result frame -> settles dispatched_no_result
      vi.clearAllMocks();
      dispatcher.mockResolvedValueOnce({
        online: true,
        result: { correlationId: 'wrong', ok: true, tool: 'unlock_screen', content: 'not-an-array', durationMs: 5 },
      });
      const resMalformed = await app.request('/?serverId=srv_target_1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
      });
      expect(resMalformed.status).toBe(200);
      expect(await resMalformed.json()).toMatchObject({ outcome: 'dispatched_no_result', reason: 'invalid_result' });
      expect(mockUpdateAuditResult).toHaveBeenCalledWith(
        mockDb,
        expect.any(String),
        expect.objectContaining({ outcome: 'dispatched_no_result' }),
      );
      expect(mockNotifyMcpAutoUnlock).not.toHaveBeenCalled();

      // 4. settleMachineExecAuditIntent returns false -> logs warning safely without breaking response
      vi.clearAllMocks();
      mockUpdateAuditResult.mockReturnValueOnce(false);
      const resWarn = await app.request('/?serverId=srv_target_1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
      });
      expect(resWarn.status).toBe(200);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ serverId: 'srv_target_1', outcome: 'completed' }),
        'machine exec audit row was not updated',
      );

      // 5. pre-dispatch unlock recheck throw AFTER staging -> settles not_dispatched without calling dispatcher
      vi.clearAllMocks();
      mockAdmitMachineAction.mockRejectedValueOnce(new Error('recheck_pg_blip'));
      const resRecheckErr = await app.request('/?serverId=srv_target_1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
      });
      expect(resRecheckErr.status).toBe(500);
      expect(dispatcher).not.toHaveBeenCalled();
      expect(mockUpdateAuditResult).toHaveBeenCalledWith(
        mockDb,
        expect.any(String),
        expect.objectContaining({ outcome: 'not_dispatched' }),
      );

      // 6. freshTarget query throw AFTER staging -> settles not_dispatched without calling dispatcher
      vi.clearAllMocks();
      mockDb.queryOne.mockRejectedValueOnce(new Error('fresh_target_read_failed'));
      const resFreshErr = await app.request('/?serverId=srv_target_1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'unlock_screen', arguments: {} }),
      });
      expect(resFreshErr.status).toBe(500);
      expect(dispatcher).not.toHaveBeenCalled();
      expect(mockUpdateAuditResult).toHaveBeenCalledWith(
        mockDb,
        expect.any(String),
        expect.objectContaining({ outcome: 'not_dispatched' }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
