import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { SESSION_INCOGNITO_UNSUPPORTED } from '../../shared/session-incognito-types.js';

const createSubSessionMock = vi.fn();
const updateSubSessionMock = vi.fn();
const sendToDaemonMock = vi.fn();
const clearAutoBootstrapStateMock = vi.fn();
const forceRegisterDeferredMock = vi.fn();
const isPendingExpiredCleanupMock = vi.fn().mockReturnValue(false);
const clearPendingExpiredCleanupMock = vi.fn();
const mockResolveServerMemberAccessOrShareDeny = vi.fn();
const mockResolveHttpShareAccess = vi.fn();
const mockResolveHttpShareAccessForCoveredSession = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: any, next: any) => {
    c.set('userId', 'test-user');
    return next();
  },
  resolveServerRole: vi.fn().mockResolvedValue('owner'),
  resolveServerMembershipRole: vi.fn().mockResolvedValue('owner'),
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveServerMemberAccessOrShareDeny: (...args: unknown[]) => mockResolveServerMemberAccessOrShareDeny(...args),
  resolveHttpShareAccess: (...args: unknown[]) => mockResolveHttpShareAccess(...args),
  resolveHttpShareAccessForCoveredSession: (...args: unknown[]) => mockResolveHttpShareAccessForCoveredSession(...args),
}));

vi.mock('../src/db/queries.js', () => ({
  getSubSessionsByServer: vi.fn(),
  getSubSessionById: vi.fn(),
  createSubSession: (...args: unknown[]) => createSubSessionMock(...args),
  updateSubSession: (...args: unknown[]) => updateSubSessionMock(...args),
  patchSubSessionPinned: vi.fn(async () => ({ updated: true, transportConfig: { pinned: true }, transportConfigVersion: 1 })),
  deleteSubSession: vi.fn(async () => {}),
  reorderSubSessions: vi.fn(),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      sendToDaemon: sendToDaemonMock,
      revalidateShareSocketsForTarget: vi.fn(),
      clearAutoBootstrapStartState: clearAutoBootstrapStateMock,
      forceRegisterDeferredAutoBootstrapStart: forceRegisterDeferredMock,
      isPendingExpiredAutoBootstrapCleanup: isPendingExpiredCleanupMock,
      clearPendingExpiredAutoBootstrapCleanup: clearPendingExpiredCleanupMock,
    }),
  },
}));

import { subSessionRoutes } from '../src/routes/sub-sessions.js';

const app = new Hono();
app.use('/*', async (c, next) => {
  (c as any).env = { DB: {} };
  return next();
});
app.route('/api/server', subSessionRoutes);

describe('sub-session routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isPendingExpiredCleanupMock.mockReset();
    isPendingExpiredCleanupMock.mockReturnValue(false);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    createSubSessionMock.mockImplementation(async (_db, id, serverId, type) => ({
      id,
      server_id: serverId,
      type,
      shell_bin: null,
      cwd: '/tmp/test',
      label: 'SDK',
      closed_at: null,
      cc_session_id: null,
      gemini_session_id: null,
      parent_session: 'deck_test_brain',
      sort_order: null,
      runtime_type: null,
      provider_id: null,
      provider_session_id: null,
      description: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      cc_preset_id: null,
      requested_model: null,
      active_model: null,
      effort: null,
      transport_config: {},
    }));
  });

  it('returns only covered sub-sessions to a share-only user', async () => {
    const { getSubSessionsByServer } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionsByServer).mockResolvedValueOnce([
      { id: 'covered' },
      { id: 'private' },
    ] as any);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValueOnce({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    mockResolveHttpShareAccessForCoveredSession
      .mockResolvedValueOnce({ membership: 'none', actor: { kind: 'share', effectiveActorRole: 'viewer' } })
      .mockResolvedValueOnce({ membership: 'none', actor: { kind: 'none' } });

    const res = await app.request('/api/server/srv1/sub-sessions');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ subSessions: [{ id: 'covered' }] });
  });

  it('accepts claude-code-sdk sub-session type', async () => {
    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'claude-code-sdk', cwd: '/tmp/test', label: 'CC SDK' }),
    });

    expect(res.status).toBe(201);
    expect(createSubSessionMock).toHaveBeenCalledWith(
      {},
      expect.any(String),
      'srv1',
      'claude-code-sdk',
      null,
      '/tmp/test',
      'CC SDK',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
  });

  it('accepts codex-sdk sub-session type', async () => {
    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'codex-sdk', cwd: '/tmp/test', label: 'Codex SDK' }),
    });

    expect(res.status).toBe(201);
    expect(createSubSessionMock).toHaveBeenCalledWith(
      {},
      expect.any(String),
      'srv1',
      'codex-sdk',
      null,
      '/tmp/test',
      'Codex SDK',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
  });

  it('PATCH /sub-sessions/:id relays subsession.restart when type changes', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex',
    } as any);

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'codex-sdk',
        cwd: '/tmp/next',
      }),
    });

    expect(res.status).toBe(200);
    expect(updateSubSessionMock).toHaveBeenCalledWith(
      {},
      'sub12345',
      'srv1',
      {
        cwd: '/tmp/next',
      },
    );
    expect(sendToDaemonMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(sendToDaemonMock.mock.calls[0]?.[0]))).toEqual({
      type: 'subsession.restart',
      sessionName: 'deck_sub_sub12345',
      agentType: 'codex-sdk',
      cwd: '/tmp/next',
    });
  });

  it('PATCH /sub-sessions/:id rejects browser-managed closedAt updates', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex',
    } as any);

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        closedAt: Date.now(),
      }),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'closed_at_managed_by_daemon' });
    expect(updateSubSessionMock).not.toHaveBeenCalled();
    expect(sendToDaemonMock).not.toHaveBeenCalled();
  });

  it('PATCH /sub-sessions/:id relays subsession.rename when only the label changes', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex',
    } as any);

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Worker Label',
      }),
    });

    expect(res.status).toBe(200);
    expect(updateSubSessionMock).toHaveBeenCalledWith(
      {},
      'sub12345',
      'srv1',
      {
        label: 'Worker Label',
      },
    );
    expect(JSON.parse(String(sendToDaemonMock.mock.calls[0]?.[0]))).toEqual({
      type: 'subsession.rename',
      sessionName: 'deck_sub_sub12345',
      label: 'Worker Label',
    });
  });

  it('allows a covered share participant to update a sub-session', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex-sdk',
    } as any);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValueOnce({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValueOnce({
      membership: 'none',
      actor: { kind: 'share', effectiveActorRole: 'participant' },
    });

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Participant Label' }),
    });

    expect(res.status).toBe(200);
    expect(updateSubSessionMock).toHaveBeenCalledWith({}, 'sub12345', 'srv1', {
      label: 'Participant Label',
    });
  });

  it('keeps every participant transportConfig shape read-only before DB or daemon mutation', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex-sdk',
      transport_config: { supervision: { mode: 'supervised_audit' } },
    } as any);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'none',
      actor: { kind: 'share', effectiveActorRole: 'participant' },
    });

    const attemptedTransportConfigs = [
      null,
      {},
      { provider: { mode: 'partial' } },
      { supervision: null },
      ...(['off', 'supervised', 'supervised_audit'] as const).map((mode) => ({
        supervision: { mode },
      })),
    ];
    for (const transportConfig of attemptedTransportConfigs) {
      const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'must-not-mutate-either', transportConfig }),
      });
      expect(res.status, JSON.stringify(transportConfig)).toBe(403);
      await expect(res.json()).resolves.toEqual({ error: 'forbidden', reason: 'share-role-denied' });
    }

    expect(updateSubSessionMock).not.toHaveBeenCalled();
    expect(sendToDaemonMock).not.toHaveBeenCalled();
  });

  it('preserves the owner sub-session transportConfig write path', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex-sdk',
      transport_config: {},
    } as any);
    const transportConfig = {
      provider: { mode: 'balanced' },
      supervision: { mode: 'off' },
    };

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transportConfig }),
    });

    expect(res.status).toBe(200);
    expect(updateSubSessionMock).toHaveBeenCalledWith({}, 'sub12345', 'srv1', {
      transport_config: transportConfig,
    });
    expect(JSON.parse(String(sendToDaemonMock.mock.calls[0]?.[0]))).toEqual({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_sub_sub12345',
      transportConfig,
    });
  });

  it('denies a shared viewer updating a sub-session', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex-sdk',
    } as any);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValueOnce({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValueOnce({
      membership: 'none',
      actor: { kind: 'share', effectiveActorRole: 'viewer' },
    });

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Denied Label' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden', reason: 'share-role-denied' });
    expect(updateSubSessionMock).not.toHaveBeenCalled();
  });

  it('PATCH /sub-sessions/:id refuses targetless automatic-audit enablement even with a live pool', async () => {
    const { getSubSessionById } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionById).mockResolvedValue({
      id: 'sub12345',
      server_id: 'srv1',
      type: 'codex-sdk',
    } as any);

    const res = await app.request('/api/server/srv1/sub-sessions/sub12345', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transportConfig: {
          supervision: {
            mode: 'supervised_audit',
            backend: 'codex-sdk',
            model: 'gpt-5.6-sol',
            timeoutMs: 30_000,
            promptVersion: 'supervision_decision_v1',
            maxParseRetries: 1,
            maxAutoContinueStreak: 2,
            maxAutoContinueTotal: 0,
            maxAuditLoops: 2,
            taskRunPromptVersion: 'task_run_status_v1',
            executionPools: {
              state: 'configured',
              primaryDevelopmentPool: {
                configs: [{
                  capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6-sol',
                  agentType: 'codex-sdk',
                  providerFamily: 'openai',
                  runtimeType: 'transport',
                  model: 'gpt-5.6-sol',
                }],
                controls: {},
              },
              economyTaskPool: { configs: [], controls: {} },
            },
          },
        },
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden', reason: 'brain_session_required' });
    expect(updateSubSessionMock).not.toHaveBeenCalled();
    expect(sendToDaemonMock).not.toHaveBeenCalled();
  });

  it('POST /sub-sessions with incognito=true returns ephemeral 201 without DB write', async () => {
    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'claude-code-sdk',
        cwd: '/tmp/secret',
        label: 'Ghost Sub',
        parent_session: 'deck_test_brain',
        incognito: true,
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(typeof body.id).toBe('string');
    expect(body.id).toHaveLength(8);
    expect(body.sessionName).toBe(`deck_sub_${body.id}`);
    expect(body.subSession).toMatchObject({
      id: body.id,
      server_id: 'srv1',
      type: 'claude-code-sdk',
      cwd: '/tmp/secret',
      label: 'Ghost Sub',
      parent_session: 'deck_test_brain',
      incognito: true,
    });
    expect(createSubSessionMock).not.toHaveBeenCalled();
  });

  it('POST /sub-sessions with incognito=true rejects unsupported session types with 400 and no DB write', async () => {
    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        cwd: '/tmp/secret',
        parent_session: 'deck_test_brain',
        incognito: true,
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: SESSION_INCOGNITO_UNSUPPORTED });
    expect(createSubSessionMock).not.toHaveBeenCalled();
  });

  it('POST /sub-sessions with auto_bootstrap=true deduplicates concurrent requests per (serverId, parent_session)', async () => {
    const { getSubSessionsByServer } = await import('../src/db/queries.js');
    const dbRows: any[] = [];
    vi.mocked(getSubSessionsByServer).mockImplementation(async () => [...dbRows]);
    sendToDaemonMock.mockReturnValue(true);
    createSubSessionMock.mockImplementation(async (_db, id, serverId, type, shellBin, cwd, label, ccId, gemId, parentSession) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const row = {
        id,
        server_id: serverId,
        type,
        shell_bin: shellBin ?? null,
        cwd: cwd ?? null,
        label: label ?? null,
        closed_at: null,
        cc_session_id: ccId ?? null,
        gemini_session_id: gemId ?? null,
        parent_session: parentSession ?? null,
        sort_order: null,
        runtime_type: 'process',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: {},
      };
      dbRows.push(row);
      return row;
    });

    const requests = Array.from({ length: 5 }, (_, idx) => app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: `Sh${idx + 1}`,
        parent_session: 'deck_prod_brain',
        auto_bootstrap: true,
      }),
    }));

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status).sort();
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<any>));

    expect(createSubSessionMock).toHaveBeenCalledTimes(1);
    expect(sendToDaemonMock).toHaveBeenCalledTimes(1);
    const createdId = bodies[0]!.id;
    expect(JSON.parse(String(sendToDaemonMock.mock.calls[0]?.[0]))).toEqual({
      type: 'subsession.start',
      id: createdId,
      sessionType: 'shell',
      shellBin: '/bin/bash',
      parentSession: 'deck_prod_brain',
    });
    expect(statuses).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(bodies.map((b) => b.id)).size).toBe(1);
    expect(bodies.filter((b) => b.startDisposition === 'dispatched')).toHaveLength(1);
    expect(bodies.filter((b) => b.reused === true && b.startDisposition === 'reused')).toHaveLength(4);
    expect(dbRows).toHaveLength(1);
  });

  it('POST /sub-sessions with auto_bootstrap=true rolls back reserved row and returns retryable 503 when bridge rejects so later retry succeeds cleanly', async () => {
    const { getSubSessionsByServer, deleteSubSession } = await import('../src/db/queries.js');
    const dbRows: any[] = [];
    vi.mocked(getSubSessionsByServer).mockImplementation(async () => [...dbRows]);
    vi.mocked(deleteSubSession).mockImplementation(async (_db, id) => {
      const idx = dbRows.findIndex((r) => r.id === id);
      if (idx !== -1) dbRows.splice(idx, 1);
    });
    sendToDaemonMock.mockReturnValue(false);
    createSubSessionMock.mockImplementation(async (_db, id, serverId, type, shellBin, cwd, label, ccId, gemId, parentSession) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const row = {
        id,
        server_id: serverId,
        type,
        shell_bin: shellBin ?? null,
        cwd: cwd ?? null,
        label: label ?? null,
        closed_at: null,
        cc_session_id: ccId ?? null,
        gemini_session_id: gemId ?? null,
        parent_session: parentSession ?? null,
        sort_order: null,
        runtime_type: 'process',
        provider_id: null,
        provider_session_id: null,
        description: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        cc_preset_id: null,
        requested_model: null,
        active_model: null,
        effort: null,
        transport_config: {},
      };
      dbRows.push(row);
      return row;
    });

    const [res1, res2] = await Promise.all([
      app.request('/api/server/srv1/sub-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'shell',
          shellBin: '/bin/bash',
          label: 'Sh1',
          parent_session: 'deck_pending_brain',
          auto_bootstrap: true,
        }),
      }),
      app.request('/api/server/srv1/sub-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'shell',
          shellBin: '/bin/bash',
          label: 'Sh1',
          parent_session: 'deck_pending_brain',
          auto_bootstrap: true,
        }),
      }),
    ]);

    expect(res1.status).toBe(503);
    expect(res2.status).toBe(503);
    await expect(res1.json()).resolves.toEqual({ error: 'subsession_start_unavailable', retryable: true });
    expect(deleteSubSession).toHaveBeenCalledTimes(2);
    expect(dbRows).toHaveLength(0);

    // Once bridge accepts delivery, retry creates cleanly without any orphan row blocking
    sendToDaemonMock.mockReturnValueOnce(true);
    const retryRes = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_pending_brain',
        auto_bootstrap: true,
      }),
    });
    expect(retryRes.status).toBe(201);
    const retryBody = await retryRes.json() as any;
    expect(retryBody.startDisposition).toBe('dispatched');
    expect(dbRows).toHaveLength(1);
  });

  it('POST /sub-sessions with auto_bootstrap=true returns existing open non-shell or nested sub-session without creating a shell, while closed rows do not block', async () => {
    const { getSubSessionsByServer } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionsByServer).mockResolvedValueOnce([
      {
        id: 'closed11',
        server_id: 'srv1',
        type: 'shell',
        parent_session: 'deck_prod_brain',
        closed_at: Date.now() - 1000,
      } as any,
      {
        id: 'worker22',
        server_id: 'srv1',
        type: 'codex-sdk',
        parent_session: 'deck_prod_brain',
        closed_at: null,
      } as any,
    ]);

    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_prod_brain',
        auto_bootstrap: true,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      id: 'worker22',
      sessionName: 'deck_sub_worker22',
      reused: true,
      subSession: { id: 'worker22', type: 'codex-sdk' },
    });
    expect(createSubSessionMock).not.toHaveBeenCalled();

    // Closed-only history allows bootstrap creation
    sendToDaemonMock.mockReturnValueOnce(true);
    vi.mocked(getSubSessionsByServer).mockResolvedValueOnce([
      {
        id: 'closed11',
        server_id: 'srv1',
        type: 'shell',
        parent_session: 'deck_prod_brain',
        closed_at: Date.now() - 1000,
      } as any,
    ]);
    const resAfterClose = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_prod_brain',
        auto_bootstrap: true,
      }),
    });
    expect(resAfterClose.status).toBe(201);
    expect(createSubSessionMock).toHaveBeenCalledTimes(1);
  });

  it('POST /sub-sessions without auto_bootstrap=true still creates Sh2/Sh3 normally alongside existing sub-sessions', async () => {
    const { getSubSessionsByServer } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionsByServer).mockResolvedValue([
      {
        id: 'sh1exist',
        server_id: 'srv1',
        type: 'shell',
        parent_session: 'deck_prod_brain',
        closed_at: null,
      } as any,
    ]);

    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh2',
        parent_session: 'deck_prod_brain',
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.reused).toBeUndefined();
    expect(createSubSessionMock).toHaveBeenCalledTimes(1);
  });

  it('ignores auto_bootstrap=true for share-only participants so start remains governed by shared WebSocket lifecycle policy', async () => {
    const { getSubSessionsByServer } = await import('../src/db/queries.js');
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValueOnce({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    mockResolveHttpShareAccess.mockResolvedValueOnce({
      membership: 'none',
      actor: { kind: 'share', effectiveActorRole: 'participant' },
    });

    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_shared_main',
        auto_bootstrap: true,
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.startDisposition).toBeUndefined();
    expect(body.reused).toBeUndefined();
    expect(getSubSessionsByServer).not.toHaveBeenCalled();
    expect(sendToDaemonMock).not.toHaveBeenCalled();
    expect(createSubSessionMock).toHaveBeenCalledTimes(1);
  });

  it('retains deferred auto-bootstrap recovery when rollback deleteSubSession throws on rejected dispatch', async () => {
    const { getSubSessionsByServer, deleteSubSession } = await import('../src/db/queries.js');
    vi.mocked(getSubSessionsByServer).mockResolvedValue([]);
    vi.mocked(deleteSubSession).mockRejectedValueOnce(new Error('db_delete_failed'));
    createSubSessionMock.mockImplementationOnce(async (_db, id, serverId, type, shellBin, cwd, _label, ccId, _gemId, parentSession) => ({
      id,
      server_id: serverId,
      type,
      shell_bin: shellBin ?? null,
      cwd: cwd ?? null,
      label: 'Sh1',
      closed_at: null,
      cc_session_id: ccId ?? null,
      gemini_session_id: null,
      parent_session: parentSession ?? null,
      sort_order: null,
      runtime_type: 'process',
      provider_id: null,
      provider_session_id: null,
      description: null,
      created_at: Date.now(),
      updated_at: Date.now(),
      cc_preset_id: null,
      requested_model: null,
      active_model: null,
      effort: null,
      transport_config: {},
    }));
    sendToDaemonMock.mockReturnValueOnce(false);

    const res = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_pending_brain',
        auto_bootstrap: true,
      }),
    });

    expect(res.status).toBe(503);
    expect(clearAutoBootstrapStateMock).not.toHaveBeenCalled();
    expect(forceRegisterDeferredMock).toHaveBeenCalledTimes(1);
    expect(forceRegisterDeferredMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'shell',
        shellBin: '/bin/bash',
        parentSession: 'deck_pending_brain',
      }),
      {},
    );
  });

  it('cleans up an expired-placeholder open row flagged on WsBridge instead of falsely returning reused, returning 503 if delete fails and creating fresh Sh1 once delete succeeds', async () => {
    const { getSubSessionsByServer, deleteSubSession } = await import('../src/db/queries.js');
    const staleRow = {
      id: 'expstale1',
      server_id: 'srv1',
      type: 'shell',
      shell_bin: '/bin/bash',
      parent_session: 'deck_pending_brain',
      closed_at: null,
    } as any;
    const dbRows: any[] = [staleRow];
    vi.mocked(getSubSessionsByServer).mockImplementation(async () => [...dbRows]);
    isPendingExpiredCleanupMock.mockImplementation((id: string) => id === 'expstale1');

    // First attempt: DELETE fails transiently -> 503 retryable, never reused
    vi.mocked(deleteSubSession).mockRejectedValueOnce(new Error('transient_delete_error'));
    const failRes = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_pending_brain',
        auto_bootstrap: true,
      }),
    });
    expect(failRes.status).toBe(503);
    expect(clearPendingExpiredCleanupMock).not.toHaveBeenCalled();
    expect(createSubSessionMock).not.toHaveBeenCalled();

    // Second attempt: DELETE succeeds -> clears pending cleanup, creates & dispatches fresh Sh1
    vi.mocked(deleteSubSession).mockImplementationOnce(async (_db, id) => {
      const idx = dbRows.findIndex((r) => r.id === id);
      if (idx !== -1) dbRows.splice(idx, 1);
    });
    sendToDaemonMock.mockReturnValueOnce(true);
    const okRes = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_pending_brain',
        auto_bootstrap: true,
      }),
    });
    expect(okRes.status).toBe(201);
    const okBody = await okRes.json() as any;
    expect(okBody.reused).toBeUndefined();
    expect(okBody.startDisposition).toBe('dispatched');
    expect(clearPendingExpiredCleanupMock).toHaveBeenCalledWith('expstale1');
    expect(createSubSessionMock).toHaveBeenCalledTimes(1);
  });

  it('isolates pending expired cleanup failures between two parent sessions on the same server', async () => {
    const { getSubSessionsByServer, deleteSubSession } = await import('../src/db/queries.js');
    const staleB = {
      id: 'exp_parent_b',
      server_id: 'srv1',
      type: 'shell',
      shell_bin: '/bin/bash',
      parent_session: 'deck_parent_B',
      closed_at: null,
    } as any;
    const reusableA = {
      id: 'open_parent_a',
      server_id: 'srv1',
      type: 'shell',
      shell_bin: '/bin/bash',
      parent_session: 'deck_parent_A',
      closed_at: null,
    } as any;
    const dbRows: any[] = [staleB];
    vi.mocked(getSubSessionsByServer).mockImplementation(async () => [...dbRows]);
    isPendingExpiredCleanupMock.mockImplementation((id: string) => id === 'exp_parent_b');
    vi.mocked(deleteSubSession).mockRejectedValue(new Error('delete_B_failed'));
    sendToDaemonMock.mockReturnValue(true);

    // 1. Parent A has no open sub-session: creates fresh Sh1 even though Parent B has a failing expired placeholder
    const createResA = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_parent_A',
        auto_bootstrap: true,
      }),
    });
    expect(createResA.status).toBe(201);
    const createBodyA = await createResA.json() as any;
    expect(createBodyA.startDisposition).toBe('dispatched');
    expect(deleteSubSession).not.toHaveBeenCalled();

    // 2. Parent A already has an open sub-session: reuses it cleanly while Parent B's placeholder still fails delete
    dbRows.push(reusableA);
    const reuseResA = await app.request('/api/server/srv1/sub-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'shell',
        shellBin: '/bin/bash',
        label: 'Sh1',
        parent_session: 'deck_parent_A',
        auto_bootstrap: true,
      }),
    });
    expect(reuseResA.status).toBe(200);
    const reuseBodyA = await reuseResA.json() as any;
    expect(reuseBodyA).toMatchObject({
      id: 'open_parent_a',
      reused: true,
      startDisposition: 'reused',
    });
    expect(deleteSubSession).not.toHaveBeenCalled();
  });
});
