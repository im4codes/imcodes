import { describe, expect, it, vi } from 'vitest';
import { execRemote } from '../../src/daemon/machine-exec-client.js';
import { computerUseCall } from '../../src/daemon/computer-use-client.js';
import { encodeMachineExecHttpEnvelope } from '../../shared/remote-exec.js';
import { encodeComputerUseHttpEnvelope } from '../../shared/computer-use.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { DaemonSharedMachineAuthorityError, resolveDaemonServerAuthHeaders } from '../../src/daemon/shared-machine-authority.js';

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
});
