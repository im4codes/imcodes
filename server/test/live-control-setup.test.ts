import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import {
  LIVE_CONTROL_SETUP_CONTROL_MARKER,
  LIVE_CONTROL_SETUP_DEPLOY_MARKER,
  LIVE_CONTROL_SETUP_PROBE_MARKER,
} from '../../shared/live-control-setup-script.js';

const mockResolveAuth = vi.fn();
vi.mock('../src/security/authorization.js', () => ({
  resolveAuth: (...args: unknown[]) => mockResolveAuth(...args),
}));

vi.mock('../src/share/machine-access.js', async () => {
  const actual = await vi.importActual<typeof import('../src/share/machine-access.js')>('../src/share/machine-access.js');
  return {
    ...actual,
    resolveMachineTargetServerId: vi.fn(async (_db: unknown, ref: string) => ref),
  };
});

vi.mock('../src/security/machine-exec-audit.js', () => ({
  stageMachineExecAuditIntent: vi.fn(() => undefined),
  settleMachineExecAuditIntent: vi.fn(async () => undefined),
}));

import { createLiveControlRoutes } from '../src/routes/live-control.js';

function makeDb(hosts: Record<string, { user_id: string; os: string; exec_enabled: boolean; revoked_at: number | null }>) {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT id, user_id, os, revoked_at, exec_enabled FROM servers')) {
        const id = String(params[0]);
        const row = hosts[id];
        return row ? [{ id, ...row }] : [];
      }
      return [];
    }),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(async () => ({ rowCount: 1 })),
  };
}

describe('live-control setup routes (/api/live-control/setup)', () => {
  const execDispatcher = vi.fn();
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api/live-control', createLiveControlRoutes(undefined, { setupExecDispatcher: execDispatcher }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAuth.mockResolvedValue({ userId: 'user-owner' });
  });

  it('enforces auth, serverId, ownership, and exec_enabled boundaries', async () => {
    const db = makeDb({
      'srv-other': { user_id: 'user-b', os: 'linux', exec_enabled: true, revoked_at: null },
      'srv-no-exec': { user_id: 'user-owner', os: 'linux', exec_enabled: false, revoked_at: null },
    });

    mockResolveAuth.mockResolvedValueOnce(null);
    expect((await app.request('/api/live-control/setup/probe?serverId=srv-no-exec', { method: 'POST' }, { DB: db } as unknown as Env)).status).toBe(401);

    mockResolveAuth.mockResolvedValueOnce({ userId: 'user-owner', credentialKind: 'daemon' });
    expect((await app.request('/api/live-control/setup/probe?serverId=srv-no-exec', { method: 'POST' }, { DB: db } as unknown as Env)).status).toBe(403);

    expect((await app.request('/api/live-control/setup/probe', { method: 'POST' }, { DB: db } as unknown as Env)).status).toBe(400);

    expect((await app.request('/api/live-control/setup/probe?serverId=srv-other', { method: 'POST' }, { DB: db } as unknown as Env)).status).toBe(403);

    const noExecRes = await app.request('/api/live-control/setup/deploy?serverId=srv-no-exec', { method: 'POST', body: '{}' }, { DB: db } as unknown as Env);
    expect(noExecRes.status).toBe(403);
    expect((await noExecRes.json()).error).toBe('exec_disabled');
    expect(execDispatcher).not.toHaveBeenCalled();
  });

  it('rejects invalid parameters before dispatching', async () => {
    const db = makeDb({
      'srv-mac': { user_id: 'user-owner', os: 'darwin', exec_enabled: true, revoked_at: null },
    });

    const badDir = await app.request('/api/live-control/setup/deploy?serverId=srv-mac', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installDir: '/tmp/$(whoami)' }),
    }, { DB: db } as unknown as Env);
    expect(badDir.status).toBe(400);

    const badMirror = await app.request('/api/live-control/setup/deploy?serverId=srv-mac', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mirror: 'evil' }),
    }, { DB: db } as unknown as Env);
    expect(badMirror.status).toBe(400);
    expect(execDispatcher).not.toHaveBeenCalled();
  });

  it('handles probe, deploy, control, and offline hosts cleanly', async () => {
    const db = makeDb({
      'srv-mac-ok': { user_id: 'user-owner', os: 'darwin', exec_enabled: true, revoked_at: null },
    });

    execDispatcher.mockResolvedValueOnce({
      online: true,
      result: {
        exitCode: 0,
        timedOut: false,
        durationMs: 120,
        stderr: '',
        stdout: `${LIVE_CONTROL_SETUP_PROBE_MARKER}${JSON.stringify({
          ok: true,
          port: 8066,
          installDir: '/Users/demo/.imcodes/minicpm-o',
          os: 'Darwin',
          arch: 'arm64',
          cpu: 'Apple M3 Max',
          gpu: 'Apple M3 Max (Metal)',
          memoryBytes: 137438953472,
          diskFreeBytes: 370575671296,
          healthRaw: '{"status":"healthy","workers":1,"available_workers":1}',
          processes: [],
          setupState: null,
          logTail: [],
        })}`,
      },
    });
    const probeRes = await app.request('/api/live-control/setup/probe?serverId=srv-mac-ok', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port: 8066 }),
    }, { DB: db } as unknown as Env);
    expect(probeRes.status).toBe(200);
    const probeJson = await probeRes.json() as { ok: boolean; probe: { health: { ok: boolean } } };
    expect(probeJson.ok).toBe(true);
    expect(probeJson.probe.health.ok).toBe(true);

    execDispatcher.mockResolvedValueOnce({
      online: true,
      result: {
        exitCode: 0,
        timedOut: false,
        durationMs: 80,
        stderr: '',
        stdout: `${LIVE_CONTROL_SETUP_DEPLOY_MARKER}{"ok":true,"started":true,"pid":9001,"port":8066}`,
      },
    });
    const deployRes = await app.request('/api/live-control/setup/deploy?serverId=srv-mac-ok', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mirror: 'modelscope', quant: 'Q4_K_M', port: 8066 }),
    }, { DB: db } as unknown as Env);
    expect(deployRes.status).toBe(200);
    expect((await deployRes.json()).deploy.pid).toBe(9001);

    execDispatcher.mockResolvedValueOnce({
      online: true,
      result: {
        exitCode: 0,
        timedOut: false,
        durationMs: 50,
        stderr: '',
        stdout: `${LIVE_CONTROL_SETUP_CONTROL_MARKER}{"ok":true,"action":"restart","port":8066,"installDir":"/tmp/d","healthRaw":"{\\"status\\":\\"healthy\\"}"}`,
      },
    });
    const ctrlRes = await app.request('/api/live-control/setup/control?serverId=srv-mac-ok', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'restart', port: 8066 }),
    }, { DB: db } as unknown as Env);
    expect(ctrlRes.status).toBe(200);
    expect((await ctrlRes.json()).control.health.ok).toBe(true);
    // Long-running restart must run detached so cold model loads never hit the 20s HTTP timeout.
    const restartFrame = execDispatcher.mock.calls[2]![2] as { command: string };
    expect(restartFrame.command).toContain('control.sh');

    execDispatcher.mockResolvedValueOnce({ online: false });
    const offlineRes = await app.request('/api/live-control/setup/probe?serverId=srv-mac-ok', {
      method: 'POST',
      body: '{}',
    }, { DB: db } as unknown as Env);
    expect(offlineRes.status).toBe(503);
    expect((await offlineRes.json()).error).toBe('host_offline');
  });
});
