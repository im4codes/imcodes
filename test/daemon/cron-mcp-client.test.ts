import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cronMcpCreate,
  cronMcpCreateSelf,
  cronMcpDelete,
  cronMcpList,
  cronMcpPause,
  cronMcpResume,
  cronMcpUpdate,
  cronMcpUpdateSelf,
} from '../../src/daemon/cron-mcp-client.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { DEVICE_TIMEZONE_HEADER } from '../../shared/http-header-names.js';
import { CRON_COMPLETION_POLICY, CRON_MANAGED_ROUTE_SEGMENT, CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT } from '../../shared/cron-types.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED } from '../../shared/daemon-token-routes.js';
import {
  CRON_RESTRICTED_ACTOR_EXTERNAL_CLI,
  CRON_RESTRICTED_ACTOR_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
} from '../../shared/shared-machine-authority.js';

const endpoint = {
  serverId: 'srv-bound',
  workerUrl: 'https://worker.test/',
  token: 'tok-bound',
};

const boundIdentity = {
  endpoint,
  runtimeServerId: endpoint.serverId,
};

function okJson(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeCreateInput(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Daily send',
    cronExpr: '0 9 * * *',
    projectName: 'proj',
    targetRole: 'brain',
    action: { type: 'send', target: 'w1', message: 'please review' },
    ...overrides,
  };
}

describe('cron MCP client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses pod-sticky /api/server/:serverId/cron with the daemon credential and strips forged identity fields', async () => {
    const fetchImpl = vi.fn(async () => okJson({ id: 'job-1' }));

    const result = await cronMcpCreate(makeCreateInput({
      userId: 'user-forged',
      serverId: 'srv-forged',
      token: 'tok-forged',
      actorId: 'actor-forged',
    }), { ...boundIdentity, fetchImpl, deviceTimezone: 'America/Denver' });

    expect(result.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://worker.test/api/server/srv-bound/cron');
    expect(url).not.toContain('/api/cron');
    // The cron API acts as the owner of the server it names, so it needs the daemon's own credential (never a forged one).
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok-bound', 'X-Server-Id': 'srv-bound' });
    expect(JSON.stringify(init.headers)).not.toContain('tok-forged');
    expect(init.headers).toMatchObject({ [DEVICE_TIMEZONE_HEADER]: 'America/Denver' });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.serverId).toBe('srv-bound');
    expect(body.userId).toBeUndefined();
    expect(body.token).toBeUndefined();
    expect(body.actorId).toBeUndefined();
    expect(body.timezone).toBeUndefined();
  });

  it('attaches runtime-derived source provenance to structured send actions', async () => {
    const fetchImpl = vi.fn(async () => okJson({ id: 'job-1' }));

    await cronMcpCreate(makeCreateInput({
      sourceSessionName: 'deck_sub_scheduler',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-bound',
      action: {
        type: 'send',
        target: 'w1',
        message: 'please review',
        sourceSessionName: 'deck_sub_forged',
        sourceProjectName: 'other',
        sourceServerId: 'srv-forged',
      },
    }), { ...boundIdentity, fetchImpl });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { action: Record<string, unknown> };
    expect(body.action).toMatchObject({
      type: 'send',
      target: 'w1',
      message: 'please review',
      sourceSessionName: 'deck_sub_scheduler',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-bound',
    });
    expect(JSON.stringify(body.action)).not.toContain('deck_sub_forged');
    expect(JSON.stringify(body.action)).not.toContain('srv-forged');
  });

  it('preserves the structured send onlyWhenIdle option in the MCP request', async () => {
    const fetchImpl = vi.fn(async () => okJson({ id: 'job-idle-only' }));

    await cronMcpCreate(makeCreateInput({
      action: { type: 'send', target: 'w1', message: 'please review', onlyWhenIdle: true },
    }), { ...boundIdentity, fetchImpl });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      action: { type: 'send', target: 'w1', message: 'please review', onlyWhenIdle: true },
    });
  });

  it('creates a direct command job for the runtime-resolved current session', async () => {
    const fetchImpl = vi.fn(async () => okJson({ id: 'job-self' }));

    const result = await cronMcpCreateSelf({
      name: 'Review status',
      cronExpr: '*/10 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_sub_scheduler',
      message: 'Review the latest status',
      timezone: 'Asia/Shanghai',
    }, { ...boundIdentity, fetchImpl });

    expect(result.status).toBe('ok');
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://worker.test/api/server/srv-bound/cron');
    expect(JSON.parse(String(init.body))).toMatchObject({
      name: 'Review status',
      cronExpr: '*/10 * * * *',
      serverId: 'srv-bound',
      projectName: 'proj',
      targetRole: 'brain',
      targetSessionName: 'deck_sub_scheduler',
      action: { type: 'command', command: 'Review the latest status', selfManaged: true },
      timezone: 'Asia/Shanghai',
      completionPolicy: CRON_COMPLETION_POLICY.RECURRING,
    });
  });

  it('rejects an empty current-session message before HTTP', async () => {
    const fetchImpl = vi.fn();
    await expect(cronMcpCreateSelf({
      name: 'Empty',
      cronExpr: '*/10 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: '   ',
    }, { ...boundIdentity, fetchImpl })).resolves.toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('updates a self-managed job without caller-supplied session identity', async () => {
    const fetchImpl = vi.fn(async () => okJson({ ok: true }));

    await cronMcpUpdateSelf({
      id: 'job-self',
      projectName: 'proj',
      cronExpr: '*/20 * * * *',
      message: 'Check progress again',
      name: 'Progress check',
      timezone: 'Asia/Shanghai',
    }, { ...boundIdentity, fetchImpl });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://worker.test/api/server/srv-bound/cron/job-self');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'Progress check',
      cronExpr: '*/20 * * * *',
      projectName: 'proj',
      action: { type: 'command', command: 'Check progress again', selfManaged: true },
      timezone: 'Asia/Shanghai',
    });
  });

  it('rejects p2p and unknown create actions before HTTP', async () => {
    const fetchImpl = vi.fn();

    const p2pResult = await cronMcpCreate(makeCreateInput({
      action: { type: 'p2p', topic: 'debate', mode: 'standard', participants: ['brain'] },
    }), { ...boundIdentity, fetchImpl });
    expect(p2pResult).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });

    const unknownResult = await cronMcpCreate(makeCreateInput({
      action: { type: 'raw', command: 'echo hi' },
    }), { ...boundIdentity, fetchImpl });
    expect(unknownResult).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts managed command actions with optional preCheck/onlyWhenIdle, forces selfManaged, strips forged cronControl, and uses versioned write routes', async () => {
    const fetchImpl = vi.fn(async () => okJson({ id: 'job-cmd-1', job: { id: 'job-cmd-1' } }));
    const preCheck = {
      script: 'echo ok',
      triggerOn: { nonZeroExit: true },
    };

    const createRes = await cronMcpCreate(makeCreateInput({
      targetRole: 'brain',
      targetSessionName: 'deck_sub_worker1',
      action: {
        type: 'command',
        command: '  Check CI status  ',
        selfManaged: false,
        onlyWhenIdle: false,
        cronControl: { contractId: 'forged', version: 999 },
        preCheck,
      },
    }), { ...boundIdentity, fetchImpl });

    expect(createRes.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [createUrl, createInit] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(createUrl).toBe(`https://worker.test/api/server/srv-bound/${CRON_MANAGED_ROUTE_SEGMENT}`);
    expect(createInit.method).toBe('POST');
    const createBody = JSON.parse(String(createInit.body));
    expect(createBody.targetSessionName).toBe('deck_sub_worker1');
    expect(createBody.action).toEqual({
      type: 'command',
      command: 'Check CI status',
      selfManaged: true,
      managedTargetOnly: true,
      onlyWhenIdle: false,
      preCheck: expect.objectContaining({ script: 'echo ok' }),
    });
    expect(createBody.action).not.toHaveProperty('cronControl');

    fetchImpl.mockClear();
    const updateRes = await cronMcpUpdate({
      id: 'job-cmd-1',
      projectName: 'proj',
      targetSessionName: null,
      action: {
        type: 'command',
        command: 'Updated check',
        cronControl: { contractId: 'forged', version: 999 },
      },
    }, { ...boundIdentity, fetchImpl });
    expect(updateRes.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [updateUrl, updateInit] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(updateUrl).toBe(`https://worker.test/api/server/srv-bound/${CRON_MANAGED_ROUTE_SEGMENT}/job-cmd-1`);
    expect(updateInit.method).toBe('PUT');
    const updateBody = JSON.parse(String(updateInit.body));
    expect(updateBody.targetSessionName).toBeNull();
    expect(updateBody.action).toEqual({
      type: 'command',
      command: 'Updated check',
      selfManaged: true,
      managedTargetOnly: true,
    });
    expect(updateBody.action).not.toHaveProperty('cronControl');

    // External-CLI restricted managed command uses dedicated restricted-managed write route.
    fetchImpl.mockClear();
    const restrictedRes = await cronMcpCreate(makeCreateInput({
      action: { type: 'command', command: 'Check restricted' },
    }), {
      ...boundIdentity,
      fetchImpl,
      loadCronAuthority: async () => ({ authority: null, restrictedExternalCli: true }),
    });
    expect(restrictedRes.status).toBe('ok');
    expect((fetchImpl.mock.calls[0] as [string, RequestInit])[0]).toBe(
      `https://worker.test/api/server/srv-bound/${CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT}`,
    );
  });

  it('fails closed on old servers lacking versioned managed write routes without falling back to /cron', async () => {
    const oldNotFoundFetch = vi.fn(async () => new Response('404 Not Found', { status: 404 }));
    const createOld = await cronMcpCreate(makeCreateInput({
      action: { type: 'command', command: 'Check status' },
    }), { ...boundIdentity, fetchImpl: oldNotFoundFetch });
    expect(createOld).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(oldNotFoundFetch).toHaveBeenCalledTimes(1);
    expect((oldNotFoundFetch.mock.calls[0] as [string, RequestInit])[0]).toBe(
      `https://worker.test/api/server/srv-bound/${CRON_MANAGED_ROUTE_SEGMENT}`,
    );

    const oldAllowlistFetch = vi.fn(async () => new Response(JSON.stringify({ error: DAEMON_TOKEN_ROUTE_NOT_ALLOWED }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    }));
    const updateOld = await cronMcpUpdate({
      id: 'job-1',
      projectName: 'proj',
      action: { type: 'command', command: 'Check status' },
    }, { ...boundIdentity, fetchImpl: oldAllowlistFetch });
    expect(updateOld).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(oldAllowlistFetch).toHaveBeenCalledTimes(1);
    expect((oldAllowlistFetch.mock.calls[0] as [string, RequestInit])[0]).toBe(
      `https://worker.test/api/server/srv-bound/${CRON_MANAGED_ROUTE_SEGMENT}/job-1`,
    );

    // Genuine missing job on a new server still surfaces not_found (not FEATURE_DISABLED).
    const missingJobFetch = vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    }));
    const missingJob = await cronMcpUpdate({
      id: 'job-missing',
      projectName: 'proj',
      action: { type: 'command', command: 'Check status' },
    }, { ...boundIdentity, fetchImpl: missingJobFetch });
    expect(missingJob).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.INTERNAL_ERROR, message: 'not_found' });

    // Legacy send create continues using existing /cron route; project-scoped updates always use /cron-managed.
    const sendFetch = vi.fn(async () => okJson({ id: 'send-1' }));
    const sendOk = await cronMcpCreate(makeCreateInput(), { ...boundIdentity, fetchImpl: sendFetch });
    expect(sendOk.status).toBe('ok');
    expect((sendFetch.mock.calls[0] as [string, RequestInit])[0]).toBe('https://worker.test/api/server/srv-bound/cron');

    const fieldOnlyOld = await cronMcpUpdate({
      id: 'job-other',
      projectName: 'proj',
      expectedProjectName: 'proj',
      name: 'Renamed',
    }, { ...boundIdentity, fetchImpl: oldNotFoundFetch });
    expect(fieldOnlyOld).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect((oldNotFoundFetch.mock.calls[1] as [string, RequestInit])[0]).toBe(
      `https://worker.test/api/server/srv-bound/${CRON_MANAGED_ROUTE_SEGMENT}/job-other`,
    );

    const sendReplaceOld = await cronMcpUpdate({
      id: 'job-other',
      projectName: 'proj',
      expectedProjectName: 'proj',
      action: { type: 'send', target: 'w1', message: 'hi' },
    }, { ...boundIdentity, fetchImpl: oldAllowlistFetch });
    expect(sendReplaceOld).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect((oldAllowlistFetch.mock.calls[1] as [string, RequestInit])[0]).toBe(
      `https://worker.test/api/server/srv-bound/${CRON_MANAGED_ROUTE_SEGMENT}/job-other`,
    );
  });

  it('rejects empty command or invalid preCheck on command create/update before HTTP', async () => {
    const fetchImpl = vi.fn();

    const emptyCmd = await cronMcpCreate(makeCreateInput({
      action: { type: 'command', command: '   ' },
    }), { ...boundIdentity, fetchImpl });
    expect(emptyCmd).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    const badPreCheck = await cronMcpUpdate({
      id: 'job-1',
      projectName: 'proj',
      action: { type: 'command', command: 'check', preCheck: { script: '' } },
    }, { ...boundIdentity, fetchImpl });
    expect(badPreCheck).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    const badIdle = await cronMcpCreate(makeCreateInput({
      action: { type: 'command', command: 'check', onlyWhenIdle: 'yes' },
    }), { ...boundIdentity, fetchImpl });
    expect(badIdle).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces the 90 day expiresAt cap before HTTP', async () => {
    const fetchImpl = vi.fn();
    const nowMs = 1_000;
    const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;

    const result = await cronMcpCreate(makeCreateInput({
      expiresAt: nowMs + ninetyDaysMs + 1,
    }), { ...boundIdentity, fetchImpl, nowMs: () => nowMs });

    expect(result).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('clamps list limit to 100 and never calls direct /api/cron', async () => {
    const fetchImpl = vi.fn(async () => okJson({ jobs: [] }));

    const result = await cronMcpList({
      projectName: 'proj',
      limit: 500,
      serverId: 'srv-forged',
      userId: 'user-forged',
      token: 'tok-forged',
      actorId: 'actor-forged',
    }, { ...boundIdentity, fetchImpl });

    expect(result).toMatchObject({ status: 'ok', limit: 100 });
    const [url] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://worker.test/api/server/srv-bound/cron?limit=100&projectName=proj');
    expect(url).not.toContain('/api/cron');
  });

  it('uses the local daemon endpoint for update and delete routes', async () => {
    const fetchImpl = vi.fn(async () => okJson({ ok: true }));

    await cronMcpUpdate({
      id: 'job-1',
      action: { type: 'send', target: 'w2', message: 'updated' },
      serverId: 'srv-forged',
      userId: 'user-forged',
      token: 'tok-forged',
      actorId: 'actor-forged',
    }, { ...boundIdentity, fetchImpl });
    await cronMcpDelete('job-1', { ...boundIdentity, fetchImpl });

    expect((fetchImpl.mock.calls[0] as [string, RequestInit])[0]).toBe('https://worker.test/api/server/srv-bound/cron/job-1');
    expect((fetchImpl.mock.calls[1] as [string, RequestInit])[0]).toBe('https://worker.test/api/server/srv-bound/cron/job-1');
    const updateBody = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(updateBody.serverId).toBeUndefined();
    expect(updateBody.userId).toBeUndefined();
    expect(updateBody.token).toBeUndefined();
    expect(updateBody.actorId).toBeUndefined();
  });

  it('uses the status route for pause and resume without changing the job payload', async () => {
    const fetchImpl = vi.fn(async () => okJson({ id: 'job-1', status: 'paused' }));
    const paused = await cronMcpPause('job-1', { ...boundIdentity, fetchImpl });
    const resumed = await cronMcpResume('job-1', { ...boundIdentity, fetchImpl });
    expect(paused.status).toBe('ok');
    expect(resumed.status).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const calls = fetchImpl.mock.calls as Array<[string, RequestInit]>;
    expect(calls[0]![0]).toBe('https://worker.test/api/server/srv-bound/cron/job-1/status');
    expect(calls[1]![0]).toBe('https://worker.test/api/server/srv-bound/cron/job-1/status');
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({ status: 'paused' });
    expect(JSON.parse(String(calls[1]![1].body))).toEqual({ status: 'active' });
  });

  it('preserves the structured send onlyWhenIdle option on updates', async () => {
    const fetchImpl = vi.fn(async () => okJson({ ok: true }));

    await cronMcpUpdate({
      id: 'job-idle-update',
      projectName: 'proj',
      action: { type: 'send', target: 'w2', message: 'updated', onlyWhenIdle: true },
    }, { ...boundIdentity, fetchImpl });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      action: { type: 'send', target: 'w2', message: 'updated', onlyWhenIdle: true },
    });
  });

  it('propagates lifecycle updates and force only on explicit deletion', async () => {
    const fetchImpl = vi.fn(async () => okJson({ ok: true }));

    await cronMcpUpdateSelf({
      id: 'job-self',
      projectName: 'proj',
      completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
      force: true,
    }, { ...boundIdentity, fetchImpl });
    await cronMcpDelete('job-self', { ...boundIdentity, fetchImpl });
    await cronMcpDelete('job-self', { ...boundIdentity, fetchImpl }, true);

    expect(JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
      projectName: 'proj',
      completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    });
    expect((fetchImpl.mock.calls[0] as [string, RequestInit])[0]).toBe(
      'https://worker.test/api/server/srv-bound/cron/job-self?force=true',
    );
    expect((fetchImpl.mock.calls[1] as [string, RequestInit])[0]).toBe(
      'https://worker.test/api/server/srv-bound/cron/job-self',
    );
    expect((fetchImpl.mock.calls[2] as [string, RequestInit])[0]).toBe(
      'https://worker.test/api/server/srv-bound/cron/job-self?force=true',
    );
  });

  it('attaches runtime-derived source provenance to update actions', async () => {
    const fetchImpl = vi.fn(async () => okJson({ ok: true }));

    await cronMcpUpdate({
      id: 'job-1',
      sourceSessionName: 'deck_sub_scheduler',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-bound',
      action: {
        type: 'send',
        target: 'w2',
        message: 'updated',
        sourceSessionName: 'deck_sub_forged',
        sourceProjectName: 'other',
        sourceServerId: 'srv-forged',
      },
    }, { ...boundIdentity, fetchImpl });

    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { action: Record<string, unknown> };
    expect(body.action).toMatchObject({
      type: 'send',
      target: 'w2',
      message: 'updated',
      sourceSessionName: 'deck_sub_scheduler',
      sourceProjectName: 'proj',
      sourceServerId: 'srv-bound',
    });
    expect(JSON.stringify(body.action)).not.toContain('deck_sub_forged');
    expect(JSON.stringify(body.action)).not.toContain('srv-forged');
  });

  it('requires a local daemon cron endpoint', async () => {
    const fetchImpl = vi.fn();

    const result = await cronMcpList({}, { endpoint: null, runtimeServerId: endpoint.serverId, fetchImpl });

    expect(result).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses the local daemon endpoint without requiring a runtime-bound identity match', async () => {
    const fetchImpl = vi.fn(async () => okJson({ jobs: [] }));

    await expect(cronMcpList({}, { endpoint, fetchImpl })).resolves.toMatchObject({
      status: 'ok',
      limit: 100,
    });
    await expect(cronMcpList({}, {
      endpoint,
      runtimeServerId: 'srv-runtime',
      fetchImpl,
    })).resolves.toMatchObject({
      status: 'ok',
      limit: 100,
    });

    expect((fetchImpl.mock.calls[0] as [string, RequestInit])[0]).toBe('https://worker.test/api/server/srv-bound/cron?limit=100');
    expect((fetchImpl.mock.calls[1] as [string, RequestInit])[0]).toBe('https://worker.test/api/server/srv-runtime/cron?limit=100');
    // The credential always names the BOUND server (the token belongs to it); only the route names the runtime server.
    expect((fetchImpl.mock.calls[1] as [string, RequestInit])[1].headers).toMatchObject({ Authorization: 'Bearer tok-bound', 'X-Server-Id': 'srv-bound' });
  });

  it('refuses to call the cron API without the daemon server credential, and never sends the request', async () => {
    const fetchImpl = vi.fn();

    for (const unbound of [
      { serverId: 'srv-local', workerUrl: 'http://127.0.0.1:19138' },
      { serverId: 'srv-local', workerUrl: 'http://127.0.0.1:19138', token: '' },
    ]) {
      const result = await cronMcpList({}, { endpoint: unbound as never, fetchImpl });
      expect(result).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.IDENTITY_REJECTED });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('says plainly that the server rejected the daemon credential (HTTP 401), without leaking the token', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } }));

    const result = await cronMcpList({}, { ...boundIdentity, fetchImpl });

    expect(result).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.IDENTITY_REJECTED });
    expect(JSON.stringify(result)).toContain('401');
    expect(JSON.stringify(result)).not.toContain('tok-bound');
  });

  it('keeps the reason of a 403 scope denial instead of reporting it as a bad credential', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'forbidden', reason: 'share-direct-surface-denied' }), { status: 403, headers: { 'Content-Type': 'application/json' } }));

    const result = await cronMcpList({}, { ...boundIdentity, fetchImpl });

    expect(result).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN, message: 'forbidden (share-direct-surface-denied)' });
    expect(JSON.stringify(result)).not.toContain('re-bind');
  });

  it('maps HTTP 403 shared_host_daemon_authority_required on cron delete to scope_forbidden with server reason', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      error: 'forbidden',
      reason: 'shared_host_daemon_authority_required',
    }), { status: 403, headers: { 'Content-Type': 'application/json' } }));

    const result = await cronMcpDelete('job-1', { ...boundIdentity, fetchImpl });

    expect(result).toEqual({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      message: 'forbidden (shared_host_daemon_authority_required)',
    });
  });

  it('sanitizes HTTP and thrown errors', async () => {
    const serverErrorFetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'failed at https://worker.test/api/server/srv-bound/cron with token=secret',
    }), { status: 500, headers: { 'Content-Type': 'application/json' } }));
    const serverError = await cronMcpList({}, { ...boundIdentity, fetchImpl: serverErrorFetch });
    expect(serverError).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.INTERNAL_ERROR });
    expect(JSON.stringify(serverError)).not.toContain('worker.test');
    expect(JSON.stringify(serverError)).not.toContain('secret');

    const thrownFetch = vi.fn(async () => {
      throw new Error('Bearer tok-bound failed at https://worker.test/api/server/srv-bound/cron\n    at stack');
    });
    const thrownError = await cronMcpList({}, { ...boundIdentity, fetchImpl: thrownFetch });
    expect(thrownError).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.INTERNAL_ERROR });
    expect(JSON.stringify(thrownError)).not.toContain('tok-bound');
    expect(JSON.stringify(thrownError)).not.toContain('worker.test');
    expect(JSON.stringify(thrownError)).not.toContain('at stack');
  });

  it('retries transient pre-connect network errors for cron_create_self without duplicating side effects', async () => {
    const connectTimeout = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(
        new Error('Connect Timeout Error (attempted address: worker.test:443, timeout: 10000ms)'),
        { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' },
      ),
    });
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(connectTimeout)
      .mockResolvedValueOnce(okJson({ id: 'job-retried' }));

    const result = await cronMcpCreateSelf({
      name: 'Hourly check',
      cronExpr: '0 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'check status',
    }, {
      ...boundIdentity,
      fetchImpl,
      preConnectRetry: { sleep: async () => {} },
    });

    expect(result).toMatchObject({ status: 'ok', body: { id: 'job-retried' } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry POST cron_create_self on post-connect ECONNRESET and preserves error cause', async () => {
    const postConnectReset = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    });
    const fetchImpl = vi.fn().mockRejectedValue(postConnectReset);

    const result = await cronMcpCreateSelf({
      name: 'Hourly check',
      cronExpr: '0 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'check status',
    }, {
      ...boundIdentity,
      fetchImpl,
      preConnectRetry: { sleep: async () => {} },
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: 'fetch failed: read ECONNRESET',
    });
  });

  it('retries idempotent GET cron_list on transient socket reset and 503 gateway errors, surfacing cause if exhausted', async () => {
    const closedSocket = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(closedSocket)
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'bad gateway' }), { status: 503 }))
      .mockResolvedValueOnce(okJson({ jobs: [{ id: 'job-1' }] }));

    const okResult = await cronMcpList({}, {
      ...boundIdentity,
      fetchImpl,
      preConnectRetry: { sleep: async () => {} },
    });
    expect(okResult).toMatchObject({ status: 'ok', body: { jobs: [{ id: 'job-1' }] } });
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const failingFetch = vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Connect Timeout Error (attempted address: https://worker.test:443, timeout: 10000ms)'), {
        name: 'ConnectTimeoutError',
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    }));
    const failed = await cronMcpList({}, {
      ...boundIdentity,
      fetchImpl: failingFetch,
      preConnectRetry: { maxAttempts: 2, sleep: async () => {} },
    });
    expect(failingFetch).toHaveBeenCalledTimes(2);
    expect(failed.status).toBe('error');
    if (failed.status === 'error') {
      expect(failed.message).toContain('fetch failed: Connect Timeout Error');
      expect(failed.message).toContain('UND_ERR_CONNECT_TIMEOUT');
      expect(failed.message).not.toContain('worker.test');
    }
  });

  it('forwards shortIntervalReason and surfaces server cron_short_interval_reason_required error cleanly', async () => {
    const serverErrMsg = 'Intervals under 20 minutes require shortIntervalReason explaining why a shorter interval is genuinely needed instead of reactive wakeups or >=20m (>=30m recommended).';
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: 'cron_short_interval_reason_required',
        thresholdMinutes: 20,
        message: serverErrMsg,
      }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(okJson({ id: 'job-short-ok' }));

    const rejected = await cronMcpCreateSelf({
      name: 'Too short without reason',
      cronExpr: '*/5 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'check status',
      completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    }, { ...boundIdentity, fetchImpl });

    expect(rejected).toEqual({
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: serverErrMsg,
    });

    const accepted = await cronMcpCreateSelf({
      name: 'Short with reason',
      cronExpr: '*/5 * * * *',
      shortIntervalReason: 'User requested 5m canary deployment polling window',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'check status',
      completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    }, { ...boundIdentity, fetchImpl });

    expect(accepted).toMatchObject({ status: 'ok' });
    const [, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      cronExpr: '*/5 * * * *',
      shortIntervalReason: 'User requested 5m canary deployment polling window',
    });
  });

  it('routes restricted external-CLI crons to the dedicated cron-restricted endpoint and never falls back to /cron on legacy rejection', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(okJson({ id: 'job-ext-cli' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'forbidden', reason: 'daemon_token_route_not_allowed' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }));

    const result = await cronMcpCreateSelf({
      name: 'Restricted check',
      cronExpr: '*/20 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'check status',
    }, {
      ...boundIdentity,
      fetchImpl,
      deviceTimezone: 'America/Denver',
      loadSharedMachineAuthority: async () => { throw new Error('should_not_be_called_directly'); },
      loadCronAuthority: async () => ({ authority: null, restrictedExternalCli: true }),
    });

    expect(result.status).toBe('ok');
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/server/srv-bound/cron-restricted');
    expect(url).not.toContain('/api/server/srv-bound/cron?');
    const headers = init.headers as Record<string, string>;
    expect(headers[CRON_RESTRICTED_ACTOR_HEADER]).toBe(CRON_RESTRICTED_ACTOR_EXTERNAL_CLI);
    expect(headers[DEVICE_TIMEZONE_HEADER]).toBe('America/Denver');
    expect(headers[SHARED_MACHINE_AUTHORITY_HEADER]).toBeUndefined();

    const legacyRejected = await cronMcpCreateSelf({
      name: 'Legacy rejected check',
      cronExpr: '*/20 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'check status',
    }, {
      ...boundIdentity,
      fetchImpl,
      loadCronAuthority: async () => ({ authority: null, restrictedExternalCli: true }),
    });

    expect(legacyRejected).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[1] as [string, RequestInit])[0]).toContain('/api/server/srv-bound/cron-restricted');
  });

  it('forwards explicit onlyWhenIdle on cronMcpCreateSelf and cronMcpUpdateSelf', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okJson({ id: 'job-created' }));

    await cronMcpCreateSelf({
      name: 'Immediate Self',
      cronExpr: '*/30 * * * *',
      projectName: 'proj',
      targetRole: 'brain',
      message: 'run now',
      onlyWhenIdle: false,
    }, { ...boundIdentity, fetchImpl });
    const createBody = JSON.parse(String((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body));
    expect(createBody.action.onlyWhenIdle).toBe(false);

    await cronMcpUpdateSelf({
      id: 'job-self-idle',
      message: 'updated metrics',
      onlyWhenIdle: true,
    }, { ...boundIdentity, fetchImpl });
    const putBody = JSON.parse(String((fetchImpl.mock.calls[1] as [string, RequestInit])[1].body));
    expect(putBody.action.onlyWhenIdle).toBe(true);
    expect(putBody.action.command).toBe('updated metrics');
  });
});
