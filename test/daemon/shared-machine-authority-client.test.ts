import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execRemote } from '../../src/daemon/machine-exec-client.js';
import { computerUseCall } from '../../src/daemon/computer-use-client.js';
import { encodeMachineExecHttpEnvelope } from '../../shared/remote-exec.js';
import { encodeComputerUseHttpEnvelope } from '../../shared/computer-use.js';
import {
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
} from '../../shared/shared-machine-authority.js';
import { HOOK_AUTHORITY_ERROR, HOOK_IDENTITY_HOOK_PATH } from '../../shared/hook-authority.js';
import { HookAuthorityUnavailableError } from '../../src/daemon/hook-port.js';
import {
  DaemonSharedMachineAuthorityError,
  SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS,
  createSessionSharedMachineAuthorityLoader,
  createSessionSharedMachineAuthorityRefresher,
  postHookSend,
  readSharedMachineAuthorityInvalidationFromResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
} from '../../src/daemon/shared-machine-authority.js';

describe('resolve daemon server auth headers', () => {
  const credentials = { serverId: 'bound-server', token: 'daemon-token' };
  const basic = { Authorization: 'Bearer daemon-token', 'X-Server-Id': 'bound-server' };

  it('uses the live loader when authority is unset and forwards its token and extra headers', async () => {
    const loadSharedMachineAuthority = vi.fn(async () => 'live-grant');
    await expect(resolveDaemonServerAuthHeaders(credentials, {
      loadSharedMachineAuthority,
      extraHeaders: { 'Content-Type': 'application/json' },
    })).resolves.toEqual({
      ...basic,
      [SHARED_MACHINE_AUTHORITY_HEADER]: 'live-grant',
      'Content-Type': 'application/json',
    });
    expect(loadSharedMachineAuthority).toHaveBeenCalledOnce();
  });

  it('does not invent authority and respects an explicitly resolved token or null', async () => {
    const loadSharedMachineAuthority = vi.fn(async () => null);
    await expect(resolveDaemonServerAuthHeaders(credentials)).resolves.toEqual(basic);
    await expect(resolveDaemonServerAuthHeaders(credentials, { loadSharedMachineAuthority })).resolves.toEqual(basic);
    await expect(resolveDaemonServerAuthHeaders({
      ...credentials, sharedMachineAuthority: 'resolved-grant',
    }, { loadSharedMachineAuthority })).resolves.toEqual({ ...basic, [SHARED_MACHINE_AUTHORITY_HEADER]: 'resolved-grant' });
    await expect(resolveDaemonServerAuthHeaders({
      ...credentials, sharedMachineAuthority: null,
    }, { loadSharedMachineAuthority })).resolves.toEqual(basic);
    expect(loadSharedMachineAuthority).toHaveBeenCalledOnce();
  });

  it('rejects loader failure with the stable typed error and original cause', async () => {
    const cause = new Error('turn ended');
    const result = resolveDaemonServerAuthHeaders(credentials, {
      loadSharedMachineAuthority: async () => { throw cause; },
    });
    await expect(result).rejects.toBeInstanceOf(DaemonSharedMachineAuthorityError);
    await expect(result).rejects.toMatchObject({ code: 'shared_machine_authority_unavailable', cause });
  });
});

describe('daemon shared machine authority clients', () => {
  it('carries the opaque authority in a header, never in exec body', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => new Response(
      JSON.stringify(encodeMachineExecHttpEnvelope('completed', {
        requestId: 'request-12345678', ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1,
      })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    await execRemote({
      serverUrl: 'https://server.example', sourceServerId: 'source', sourceToken: 'owner-token',
      targetServerId: 'target', command: 'hostname', sharedMachineAuthority: 'signed-authority',
      fetchImpl: fetchImpl as typeof fetch,
    });
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.headers).toMatchObject({ [SHARED_MACHINE_AUTHORITY_HEADER]: 'signed-authority' });
    expect(String(init.body)).not.toContain('signed-authority');
  });

  it('carries the same authority header for computer use', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(encodeComputerUseHttpEnvelope(
      'completed',
      { correlationId: 'request-12345678', ok: true, tool: 'list_apps', content: [], durationMs: 1 },
    )), { status: 200, headers: { 'content-type': 'application/json' } }));
    await computerUseCall({
      serverUrl: 'https://server.example', sourceServerId: 'source', sourceToken: 'owner-token',
      targetServerId: 'target', tool: 'list_apps', sharedMachineAuthority: 'signed-authority',
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(fetchImpl.mock.calls[0]![1]!.headers)
      .toMatchObject({ [SHARED_MACHINE_AUTHORITY_HEADER]: 'signed-authority' });
  });

  it('tolerates >2s /shared-machine-authority stalls, retries transient timeouts safely, and keeps 403/409/unavailable fail-closed', async () => {
    expect(SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);

    // 1. A >2s stall (2.3s) finishes cleanly without timing out under the relaxed 10s budget
    const slowAuthorityServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== SHARED_MACHINE_AUTHORITY_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, required: true, authority: 'sma.after-stall' }));
      }, 2_300);
    });
    await new Promise<void>((resolve) => slowAuthorityServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = slowAuthorityServer.address();
      if (!addr || typeof addr === 'string') throw new Error('expected port');
      const load = createSessionSharedMachineAuthorityLoader({
        callerSessionName: 'deck_sub_worker',
        resourceOwner: { sessionName: 'deck_sub_worker', sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        requireHookPort: async () => addr.port,
      });
      await expect(load()).resolves.toBe('sma.after-stall');
    } finally {
      await new Promise<void>((resolve, reject) => slowAuthorityServer.close((e) => (e ? reject(e) : resolve())));
    }

    // 2. Short-timeout transient retry recovers on /shared-machine-authority, NEVER retries HTTP 403/409,
    // and NEVER retries non-idempotent /send requests
    let mode: 'timeout_then_ok' | 'http_403' | 'http_409' | 'slow_send' = 'timeout_then_ok';
    let hits = 0;
    const retryServer = http.createServer((req, res) => {
      hits += 1;
      if (mode === 'timeout_then_ok') {
        const current = hits;
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, required: true, authority: `sma.attempt.${current}` }));
        }, current === 1 ? 250 : 10);
        return;
      }
      if (mode === 'http_403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'shared_machine_authority_unavailable' }));
        return;
      }
      if (mode === 'http_409') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'stale_runtime' }));
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }, 250);
    });
    await new Promise<void>((resolve) => retryServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = retryServer.address();
      if (!addr || typeof addr === 'string') throw new Error('expected port');

      hits = 0;
      mode = 'timeout_then_ok';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        100,
      )).resolves.toEqual({ ok: true, required: true, authority: 'sma.attempt.2' });
      expect(hits).toBe(2);

      hits = 0;
      mode = 'http_403';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        100,
      )).rejects.toThrow('shared_machine_authority_unavailable');
      expect(hits).toBe(1);

      hits = 0;
      mode = 'http_409';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        100,
      )).rejects.toThrow('stale_runtime');
      expect(hits).toBe(1);

      hits = 0;
      mode = 'slow_send';
      await expect(postHookSend(
        addr.port,
        { from: 'a', to: 'b', message: 'hi' },
        '/send',
        'deck_sub_worker',
        80,
      )).rejects.toThrow('hook request timed out after 80ms');
      expect(hits).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => retryServer.close((e) => (e ? reject(e) : resolve())));
    }

    // 3. HookAuthorityUnavailableError preserves daemon_hook_unavailable cause and never degrades to null
    const hookErr = new HookAuthorityUnavailableError(
      HOOK_AUTHORITY_ERROR.hookUnavailable,
      SHARED_MACHINE_AUTHORITY_HOOK_PATH,
      'recorded owner pid 13065 did not answer /hook-identity',
    );
    const loadUnavailable = createSessionSharedMachineAuthorityLoader({
      callerSessionName: 'deck_sub_worker',
      resourceOwner: { sessionName: 'deck_sub_worker', sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
      requireHookPort: async () => { throw hookErr; },
    });
    await expect(resolveDaemonServerAuthHeaders(
      { serverId: 'bound-server', token: 'daemon-token' },
      { loadSharedMachineAuthority: loadUnavailable },
    )).rejects.toMatchObject({
      code: 'shared_machine_authority_unavailable',
      cause: hookErr,
    });
  });

  it('settles boundedly and keeps received HTTP rejection statuses terminal when response streams abort, close incomplete, or stall after headers', async () => {
    let phaseMode: 'abort_403' | 'abort_409' | 'stall_after_403' | 'abort_200' = 'abort_403';
    let hits = 0;
    const responseLifecycleServer = http.createServer((req, res) => {
      hits += 1;
      if (phaseMode === 'abort_403') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': '64' });
        res.write('{"ok":false');
        setTimeout(() => req.socket.destroy(), 15);
        return;
      }
      if (phaseMode === 'abort_409') {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Content-Length': '64' });
        res.write('{"ok":false');
        setTimeout(() => req.socket.destroy(), 15);
        return;
      }
      if (phaseMode === 'stall_after_403') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': '64' });
        res.write('{"ok":false');
        // Intentionally never end() so the post-header wall-clock timeout fires.
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '64' });
      res.write('{"ok":true');
      setTimeout(() => req.socket.destroy(), 15);
    });
    await new Promise<void>((resolve) => responseLifecycleServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = responseLifecycleServer.address();
      if (!addr || typeof addr === 'string') throw new Error('expected TCP port');

      hits = 0;
      phaseMode = 'abort_403';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        500,
      )).rejects.toMatchObject({ statusCode: 403 });
      expect(hits).toBe(1);

      hits = 0;
      phaseMode = 'abort_409';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        500,
      )).rejects.toMatchObject({ statusCode: 409 });
      expect(hits).toBe(1);

      hits = 0;
      phaseMode = 'stall_after_403';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        80,
      )).rejects.toMatchObject({ statusCode: 403 });
      expect(hits).toBe(1);

      hits = 0;
      phaseMode = 'abort_200';
      await expect(postHookSend(
        addr.port,
        { sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        'deck_sub_worker',
        500,
      )).rejects.toMatchObject({ statusCode: 200 });
      expect(hits).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => responseLifecycleServer.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it('refreshes stale owner authority via SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH in child MCP processes', async () => {
    const refreshServer = http.createServer((req, res) => {
      if (req.url !== SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { usedAuthority?: unknown };
        expect(payload.usedAuthority).toBe('trg_old_hook');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, retry: true, authority: 'trg_new_hook' }));
      });
    });
    await new Promise<void>((resolve) => refreshServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = refreshServer.address();
      if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
      const refresher = createSessionSharedMachineAuthorityRefresher({
        callerSessionName: 'deck_proj_brain',
        resourceOwner: { sessionName: 'deck_proj_brain', sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        resolveHookAuthority: async () => ({ ok: true, port: addr.port, owner: null }),
      });
      await expect(refresher('trg_old_hook')).resolves.toEqual({ retry: true, authority: 'trg_new_hook' });
    } finally {
      await new Promise<void>((resolve, reject) => refreshServer.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it('does NOT trigger refresh on bare 403 shared_machine_authority_invalid without turn_authority_invalidated header and never auto-bumps 409 runtimeEpoch', async () => {
    const refreshSharedMachineAuthority = vi.fn(async () => ({ retry: true, authority: 'trg_never_used' }));
    for (const reason of ['shared_machine_authority_invalid', 'invalid_shared_machine_authority']) {
      const bareRes = await withSharedMachineAuthorityRetry(
        {
          loadSharedMachineAuthority: async () => 'trg_initial',
          refreshSharedMachineAuthority,
        },
        async () => {
          const result = new Response(JSON.stringify({ error: 'forbidden', reason }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
          return {
            result,
            authorityInvalidated: await readSharedMachineAuthorityInvalidationFromResponse(result),
          };
        },
      );
      expect(bareRes.status).toBe(403);
    }
    expect(refreshSharedMachineAuthority).not.toHaveBeenCalled();

    let epoch409Hits = 0;
    const epoch409Server = http.createServer((_req, res) => {
      epoch409Hits += 1;
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'stale_runtime' }));
    });
    await new Promise<void>((resolve) => epoch409Server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = epoch409Server.address();
      if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
      const refresher = createSessionSharedMachineAuthorityRefresher({
        callerSessionName: 'deck_proj_brain',
        resourceOwner: { sessionName: 'deck_proj_brain', sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        resolveHookAuthority: async () => ({ ok: true, port: addr.port, owner: null }),
      });
      await expect(refresher('trg_stale')).resolves.toEqual({ retry: false, reason: 'refresh_hook_failed' });
      expect(epoch409Hits).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => epoch409Server.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it('recovers across a bumped runtimeEpoch via createResourceOwnerHookWithEpochRefresh in refresh hook callers', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'imcodes-epoch-refresh-'));
    writeFileSync(join(tmpHome, 'sessions.json'), JSON.stringify({
      sessions: {
        deck_proj_brain: {
          state: 'running',
          sessionInstanceId: 'inst-1',
          runtimeEpoch: 'ep-2',
        },
      },
    }));
    const seenEpochs: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH) {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { runtimeEpoch?: string };
          seenEpochs.push(String(payload.runtimeEpoch ?? ''));
          if (payload.runtimeEpoch === 'ep-1') {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, retry: true, authority: null }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
      const refresher = createSessionSharedMachineAuthorityRefresher({
        callerSessionName: 'deck_proj_brain',
        resourceOwner: { sessionName: 'deck_proj_brain', sessionInstanceId: 'inst-1', runtimeEpoch: 'ep-1' },
        env: { IMCODES_HOME: tmpHome },
        resolveHookAuthority: async () => ({ ok: true, port: addr.port, owner: null }),
      });
      await expect(refresher('trg_stale_epoch')).resolves.toEqual({ retry: true, authority: null });
      expect(seenEpochs).toEqual(['ep-1', 'ep-2']);
      // Subsequent calls reuse the refreshed runtimeEpoch without hitting 409 again.
      await expect(refresher('trg_stale_epoch')).resolves.toEqual({ retry: true, authority: null });
      expect(seenEpochs).toEqual(['ep-1', 'ep-2', 'ep-2']);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
