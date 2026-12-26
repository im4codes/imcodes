import { describe, it, expect, vi } from 'vitest';
import { execRemote, listMachines, MachineControlPlaneError, MAX_LIST_RESPONSE_BYTES, resolveMachineListMaxResponseBytes } from '../../src/daemon/machine-exec-client.js';
import {
  encodeMachineExecHttpEnvelope,
  encodeMachineExecHttpStreamChunk,
  encodeMachineExecHttpStreamResult,
  MACHINE_EXEC_HTTP_ENVELOPE_VERSION,
  MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES,
  MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE,
  MACHINE_LIST_MAX_ITEMS,
  MACHINE_LIST_MAX_ITEMS_ENV,
  REMOTE_EXEC_MAX_OUTPUT_BYTES,
  type RemoteExecResult,
} from '../../shared/remote-exec.js';
import { CONTROLLED_NODE_ID_MIN } from '../../shared/controlled-node-identity.js';

// Build a valid server envelope exactly as the server route encodes it.
function envelope(outcome: Parameters<typeof encodeMachineExecHttpEnvelope>[0], result?: RemoteExecResult): typeof fetch {
  const body = JSON.stringify(encodeMachineExecHttpEnvelope(outcome, result));
  return (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
}
function raw(status: number, text: string): typeof fetch {
  return (async () => new Response(text, { status })) as unknown as typeof fetch;
}
const completed: RemoteExecResult = { requestId: 'r', ok: true, exitCode: 7, stdout: 'hi', stderr: '', durationMs: 3 };
const base = { serverUrl: 'https://app.im.codes/', sourceServerId: 's1', sourceToken: 't1', targetServerId: 'tgt' };

function streamed(frames: unknown[], delayAfterFirst = false): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('accept')).toBe(MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (frame: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
        if (!delayAfterFirst) {
          frames.forEach(write);
          controller.close();
          return;
        }
        write(frames[0]);
        setTimeout(() => {
          frames.slice(1).forEach(write);
          controller.close();
        }, 25);
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': `${MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE}; charset=utf-8` },
    });
  }) as unknown as typeof fetch;
}

describe('execRemote client — shared strict decoder (transport-safe)', () => {
  it('passes through a completed envelope + fields (nonzero exit still completed)', async () => {
    const r = await execRemote({ ...base, command: 'echo hi', fetchImpl: envelope('completed', completed) });
    expect(r.outcome).toBe('completed'); expect(r.stdout).toBe('hi'); expect(r.exitCode).toBe(7); expect(r.ok).toBe(true);
  });
  it('preserves a valid not_dispatched envelope (retry-safe, no result fields)', async () => {
    const r = await execRemote({ ...base, command: 'x', fetchImpl: envelope('not_dispatched') });
    expect(r.outcome).toBe('not_dispatched'); expect(r.stdout).toBeUndefined(); expect(r.ok).toBeUndefined();
  });
  it('preserves a valid dispatched_no_result envelope (indeterminate)', async () => {
    const r = await execRemote({ ...base, command: 'x', fetchImpl: envelope('dispatched_no_result') });
    expect(r.outcome).toBe('dispatched_no_result');
  });
  it('a fetch rejection is INDETERMINATE, never retry-safe not_dispatched', async () => {
    const failing = (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
    expect((await execRemote({ ...base, command: 'x', fetchImpl: failing })).outcome).toBe('dispatched_no_result');
  });
  it('non-envelope 4xx/5xx (proxy/gateway) are INDETERMINATE, not not_dispatched', async () => {
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(403, JSON.stringify({ error: 'forbidden', reason: 'exec_disabled' })) })).outcome).toBe('dispatched_no_result');
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(502, 'Bad Gateway') })).outcome).toBe('dispatched_no_result');
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(504, '<html>gw timeout</html>') })).outcome).toBe('dispatched_no_result');
  });
  it('rejects wrong protocol/version, illegal outcome, forged not_dispatched result, and non-json as indeterminate', async () => {
    const V = MACHINE_EXEC_HTTP_ENVELOPE_VERSION;
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(200, JSON.stringify({ version: V, outcome: 'completed', reason: 'completed', ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1 })) })).outcome).toBe('dispatched_no_result'); // missing protocol
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(200, JSON.stringify({ protocol: 'machine_exec_http', version: 999, outcome: 'completed', reason: 'completed' })) })).outcome).toBe('dispatched_no_result');
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(200, JSON.stringify({ protocol: 'machine_exec_http', version: V, outcome: 'retry_me', reason: 'completed' })) })).outcome).toBe('dispatched_no_result');
    // A not_dispatched envelope carrying result fields is rejected by the shared cross-field check → indeterminate.
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(200, JSON.stringify({ protocol: 'machine_exec_http', version: V, outcome: 'not_dispatched', reason: 'target_offline', ok: true, stdout: 'forged' })) })).outcome).toBe('dispatched_no_result');
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(200, 'not json') })).outcome).toBe('dispatched_no_result');
  });
  it('rejects an over-cap response body (escaping-aware shared cap, not buffered whole)', async () => {
    const huge = JSON.stringify({ protocol: 'machine_exec_http', version: MACHINE_EXEC_HTTP_ENVELOPE_VERSION, outcome: 'completed', reason: 'completed', ok: true, exitCode: 0, stdout: 'x'.repeat(13 * REMOTE_EXEC_MAX_OUTPUT_BYTES), stderr: '', durationMs: 1 });
    expect((await execRemote({ ...base, command: 'x', fetchImpl: raw(200, huge) })).outcome).toBe('dispatched_no_result');
  });
  it('cancels a chunked response immediately after crossing the shared byte cap', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let reads = 0;
    let cancelled = false;
    const response = {
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: chunk }),
          cancel: async () => { cancelled = true; },
        }),
      },
    } as unknown as Response;
    const fetchImpl = (async () => {
      reads += 1;
      return response;
    }) as unknown as typeof fetch;
    const result = await execRemote({ ...base, command: 'x', fetchImpl });
    expect(result.outcome).toBe('dispatched_no_result');
    expect(cancelled).toBe(true);
    expect(reads).toBe(1);
    expect(MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES).toBeGreaterThan(chunk.byteLength);
  });
  it('does NOT send a caller idempotencyKey in the request body', async () => {
    let sentBody = '';
    const capturing = (async (_u: string, init: RequestInit) => { sentBody = String(init.body); return new Response(JSON.stringify(encodeMachineExecHttpEnvelope('dispatched_no_result')), { status: 200 }); }) as unknown as typeof fetch;
    await execRemote({ ...base, command: 'echo', shell: 'bash', timeoutMs: 5000, fetchImpl: capturing });
    expect(sentBody).not.toMatch(/idempotencyKey/);
    expect(JSON.parse(sentBody)).toEqual({ command: 'echo', shell: 'bash', timeoutMs: 5000 });
  });

  it('delivers stdout/stderr fragments before resolving the complete terminal result', async () => {
    const output: Array<{ seq: number; stream: string; chunk: string }> = [];
    let settled = false;
    const terminal = encodeMachineExecHttpEnvelope('completed', {
      ...completed,
      stdout: 'firstsecond',
      stderr: 'warn',
    });
    const pending = execRemote({
      ...base,
      command: 'long task',
      fetchImpl: streamed([
        encodeMachineExecHttpStreamChunk({ seq: 0, stream: 'stdout', chunk: 'first' }),
        encodeMachineExecHttpStreamChunk({ seq: 1, stream: 'stderr', chunk: 'warn' }),
        encodeMachineExecHttpStreamChunk({ seq: 2, stream: 'stdout', chunk: 'second' }),
        encodeMachineExecHttpStreamResult(terminal),
      ], true),
      onOutput: (chunk) => {
        expect(settled).toBe(false);
        output.push(chunk);
      },
    });

    await expect.poll(() => output.length).toBeGreaterThan(0);
    expect(settled).toBe(false);
    const result = await pending;
    settled = true;
    expect(output).toEqual([
      { seq: 0, stream: 'stdout', chunk: 'first' },
      { seq: 1, stream: 'stderr', chunk: 'warn' },
      { seq: 2, stream: 'stdout', chunk: 'second' },
    ]);
    expect(result).toMatchObject({ outcome: 'completed', stdout: 'firstsecond', stderr: 'warn', exitCode: 7 });
  });

  it('treats malformed, out-of-order, or unterminated streams as indeterminate', async () => {
    const terminal = encodeMachineExecHttpStreamResult(encodeMachineExecHttpEnvelope('completed', completed));
    const cases = [
      [encodeMachineExecHttpStreamChunk({ seq: 1, stream: 'stdout', chunk: 'late' }), terminal],
      [{ injected: true }, terminal],
      [encodeMachineExecHttpStreamChunk({ seq: 0, stream: 'stdout', chunk: 'only' })],
      [terminal, terminal],
    ];
    for (const frames of cases) {
      const result = await execRemote({ ...base, command: 'x', fetchImpl: streamed(frames), onOutput: () => {} });
      expect(result).toEqual({ outcome: 'dispatched_no_result' });
    }
  });

  it('keeps the terminal result authoritative when a progress consumer throws', async () => {
    const terminal = encodeMachineExecHttpStreamResult(encodeMachineExecHttpEnvelope('completed', completed));
    const result = await execRemote({
      ...base,
      command: 'x',
      fetchImpl: streamed([
        encodeMachineExecHttpStreamChunk({ seq: 0, stream: 'stdout', chunk: 'hi' }),
        terminal,
      ]),
      onOutput: () => { throw new Error('consumer disconnected'); },
    });
    expect(result).toMatchObject({ outcome: 'completed', stdout: 'hi', exitCode: 7 });
  });
});

describe('listMachines client — bounded strict, typed control-plane failure', () => {
  const items = [
    { serverId: 'a', name: 'a', refName: 'a', displayName: 'A', online: true, nodeRole: 'controlled', execEnabled: true, os: 'linux' },
    { serverId: 'b', name: 'b', refName: 'b', displayName: 'B', online: false, nodeRole: 'controlled', execEnabled: true },
    { serverId: 'c', name: 'c', refName: 'c', displayName: 'C', online: true, nodeRole: 'controlled', execEnabled: false },
  ].map((item, index) => ({
    ...item,
    nodeId: String(BigInt(CONTROLLED_NODE_ID_MIN) + BigInt(index)),
  }));
  const list200 = (machines: unknown) => (async () => new Response(JSON.stringify({ machines }), { status: 200 })) as unknown as typeof fetch;
  const opts = { serverUrl: base.serverUrl, sourceServerId: 's1', sourceToken: 't1' };
  it('excludes offline but keeps exec-disabled machines visible; forwards canonical os', async () => {
    const r = await listMachines({ ...opts, fetchImpl: list200(items) });
    expect(r.map((m) => m.serverId)).toEqual(['a', 'c']); expect(r[0]!.os).toBe('linux');
  });
  it('includes all when includeOffline is set', async () => {
    expect((await listMachines({ ...opts, includeOffline: true, fetchImpl: list200(items) })).length).toBe(3);
  });
  it('forwards the private shared-turn authority during discovery', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('x-imcodes-shared-machine-authority')).toBe('signed-turn');
      return new Response(JSON.stringify({ machines: items }), { status: 200 });
    });
    await listMachines({ ...opts, sharedMachineAuthority: 'signed-turn', fetchImpl: fetchImpl as typeof fetch });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it('accepts a mixed legacy + post-migration list where empty refName means no deprecated alias', async () => {
    const mixed = [
      { ...items[0], refName: '' },
      { ...items[1], refName: 'legacy-node' },
    ];
    await expect(listMachines({
      ...opts,
      includeOffline: true,
      fetchImpl: list200(mixed),
    })).resolves.toEqual(mixed);
  });
  it('accepts access roles from a new server and rejects unknown roles', async () => {
    const shared = [{ ...items[0], accessRole: 'participant' }];
    expect(await listMachines({ ...opts, fetchImpl: list200(shared) }))
      .toEqual([expect.objectContaining({ serverId: 'a', accessRole: 'participant' })]);
    await expect(listMachines({
      ...opts,
      fetchImpl: list200([{ ...items[0], accessRole: 'administrator' }]),
    })).rejects.toBeInstanceOf(MachineControlPlaneError);
  });
  it('tolerates the display-only version fields a newer Server adds, but not wrong types', async () => {
    const versioned = [{ ...items[0], daemonVersion: '2026.8.3447-dev.3884', updateAvailable: true }];
    expect((await listMachines({ ...opts, fetchImpl: list200(versioned) })).map((m) => m.serverId))
      .toEqual(['a']);
    await expect(listMachines({
      ...opts,
      fetchImpl: list200([{ ...items[0], daemonVersion: 3447 }]),
    })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({
      ...opts,
      fetchImpl: list200([{ ...items[0], updateAvailable: 'yes' }]),
    })).rejects.toBeInstanceOf(MachineControlPlaneError);
  });
  it('throws on non-2xx / transport / non-json (never a silent empty list)', async () => {
    await expect(listMachines({ ...opts, fetchImpl: raw(401, '{}') })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({ ...opts, fetchImpl: raw(503, 'unavailable') })).rejects.toBeInstanceOf(MachineControlPlaneError);
    const failing = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    await expect(listMachines({ ...opts, fetchImpl: failing })).rejects.toBeInstanceOf(MachineControlPlaneError);
  });
  it('throws on strict-item violations: unknown key, non-canonical os, non-controlled role, over-limit', async () => {
    await expect(listMachines({ ...opts, fetchImpl: list200([{ ...items[0], bogus: 1 }]) })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({ ...opts, fetchImpl: list200([{ ...items[0], os: 'solaris' }]) })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({ ...opts, fetchImpl: list200([{ ...items[0], nodeRole: 'full' }]) })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({ ...opts, fetchImpl: list200([{ ...items[0], nodeId: 1234567890 }]) })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({ ...opts, fetchImpl: list200([{ ...items[0], nodeId: '0123456789' }]) })).rejects.toBeInstanceOf(MachineControlPlaneError);
    await expect(listMachines({ ...opts, fetchImpl: list200([{ ...items[0], refName: 'bad target' }]) })).rejects.toBeInstanceOf(MachineControlPlaneError);
    const tooMany = Array.from({ length: MACHINE_LIST_MAX_ITEMS + 1 }, (_v, i) => ({ ...items[0], serverId: `s${i}`, refName: `r${i}` }));
    await expect(listMachines({ ...opts, fetchImpl: list200(tooMany) })).rejects.toBeInstanceOf(MachineControlPlaneError);
  });
  it('accepts default MACHINE_LIST_MAX_ITEMS (200) full DTOs within MAX_LIST_RESPONSE_BYTES and scales byte cap proportionally for 2000+', async () => {
    const buildFullItem = (i: number) => ({
      serverId: `srv_${String(i).padStart(6, '0')}_abcdef`,
      nodeId: String(BigInt(CONTROLLED_NODE_ID_MIN) + BigInt(i)),
      name: `controlled-node-${String(i).padStart(4, '0')}`,
      refName: `node-${String(i).padStart(4, '0')}`,
      displayName: `Production Node ${String(i).padStart(4, '0')} (rack-a)`,
      online: i % 2 === 0,
      nodeRole: 'controlled',
      execEnabled: true,
      os: i % 3 === 0 ? 'win' : i % 3 === 1 ? 'mac' : 'linux',
      lastSeenMs: 1_760_000_000_000 + i,
      accessRole: 'owner',
      daemonVersion: '2026.12.100-dev.1234',
      updateAvailable: false,
      autoUnlockConfigured: true,
      hostServerId: `host_${String(i % 20).padStart(4, '0')}`,
      teamIds: ['team-alpha-001', 'team-beta-002'],
      teamNames: ['Operations Cluster', 'Production West'],
      upgradeStatus: 'idle',
      upgradeTargetVersion: '2026.12.101',
      upgradeReason: 'none',
      capabilities: [
        'exec_remote',
        'file_transfer',
        'remote_desktop',
        'remote_desktop_installable',
        'computer_use',
        'port_forward',
        'terminal_pty',
        'local_panel',
        'worker_refresh',
        'auto_unlock',
      ],
    });

    expect(MAX_LIST_RESPONSE_BYTES).toBe(1_000_000);
    expect(resolveMachineListMaxResponseBytes(MACHINE_LIST_MAX_ITEMS)).toBe(MAX_LIST_RESPONSE_BYTES);
    expect(resolveMachineListMaxResponseBytes(2000)).toBe(2000 * 4_096);
    expect(resolveMachineListMaxResponseBytes(5000)).toBe(5000 * 4_096);

    const defaultMaxFleet = Array.from({ length: MACHINE_LIST_MAX_ITEMS }, (_v, i) => buildFullItem(i));
    const defaultPayload = JSON.stringify({ machines: defaultMaxFleet });
    expect(Buffer.byteLength(defaultPayload, 'utf8')).toBeLessThanOrEqual(MAX_LIST_RESPONSE_BYTES);
    const defaultListed = await listMachines({ ...opts, includeOffline: true, fetchImpl: raw(200, defaultPayload) });
    expect(defaultListed).toHaveLength(MACHINE_LIST_MAX_ITEMS);

    const overByteCap = ' '.repeat(resolveMachineListMaxResponseBytes(MACHINE_LIST_MAX_ITEMS) + 1);
    await expect(listMachines({ ...opts, fetchImpl: raw(200, overByteCap) }))
      .rejects.toMatchObject({
        name: 'MachineControlPlaneError',
        kind: 'malformed',
        message: expect.stringContaining('exceeded byte cap'),
      });

    const prev = process.env[MACHINE_LIST_MAX_ITEMS_ENV];
    try {
      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2000';
      const fleet2000 = Array.from({ length: 2000 }, (_v, i) => buildFullItem(i));
      const payload2000 = JSON.stringify({ machines: fleet2000 });
      expect(Buffer.byteLength(payload2000, 'utf8')).toBeLessThanOrEqual(resolveMachineListMaxResponseBytes(2000));
      const listed2000 = await listMachines({ ...opts, includeOffline: true, fetchImpl: raw(200, payload2000) });
      expect(listed2000).toHaveLength(2000);
    } finally {
      if (prev === undefined) delete process.env[MACHINE_LIST_MAX_ITEMS_ENV];
      else process.env[MACHINE_LIST_MAX_ITEMS_ENV] = prev;
    }
  });
  it('honors IMCODES_MACHINE_LIST_MAX_ITEMS dynamically, declares ?maxItems= to server, and scales response byte cap proportionally', async () => {
    const prev = process.env[MACHINE_LIST_MAX_ITEMS_ENV];
    try {
      const seenUrls: string[] = [];
      const capture200 = (machines: unknown) => (async (url: string | URL | Request) => {
        seenUrls.push(String(url));
        return new Response(JSON.stringify({ machines }), { status: 200 });
      }) as unknown as typeof fetch;

      delete process.env[MACHINE_LIST_MAX_ITEMS_ENV];
      expect(await listMachines({ ...opts, includeOffline: true, fetchImpl: capture200(items) })).toHaveLength(3);
      expect(seenUrls.at(-1)).toContain('maxItems=200');

      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2';
      expect(await listMachines({ ...opts, includeOffline: true, fetchImpl: capture200(items.slice(0, 2)) })).toHaveLength(2);
      expect(seenUrls.at(-1)).toContain('maxItems=2');
      await expect(listMachines({ ...opts, includeOffline: true, fetchImpl: list200(items) }))
        .rejects.toMatchObject({ name: 'MachineControlPlaneError', kind: 'malformed' });

      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2500';
      const overDefault = Array.from({ length: 2500 }, (_v, i) => ({
        ...items[0],
        serverId: `dyn_${i}`,
        nodeId: String(BigInt(CONTROLLED_NODE_ID_MIN) + BigInt(i)),
        refName: `dyn-${i}`,
      }));
      expect(await listMachines({ ...opts, includeOffline: true, fetchImpl: capture200(overDefault) })).toHaveLength(2500);
      expect(seenUrls.at(-1)).toContain('maxItems=2500');
    } finally {
      if (prev === undefined) delete process.env[MACHINE_LIST_MAX_ITEMS_ENV];
      else process.env[MACHINE_LIST_MAX_ITEMS_ENV] = prev;
    }
  });
  it('accepts hostServerId, the additive field that took the control plane down', async () => {
    // A controlled node co-located with a daemon carries host_server_id, and the
    // Server emits it as `hostServerId`. It was added to the machine DTO but
    // never added to this allow-list nor to the Server's daemon-strip list, so
    // every daemon rejected the WHOLE list -- `machine control plane: malformed`
    // -- the moment any one machine had a canonical host. Presentation only:
    // access is still resolved server-side per request.
    const withHost = [{ ...items[0], hostServerId: 'daemon-server-id' }];
    const r = await listMachines({ ...opts, fetchImpl: list200(withHost) });
    expect(r.map((m) => m.serverId)).toEqual(['a']);
  });

  it('only a valid empty {machines:[]} is a real empty account', async () => {
    expect(await listMachines({ ...opts, fetchImpl: list200([]) })).toEqual([]);
    await expect(listMachines({
      ...opts,
      fetchImpl: (async () => new Response(JSON.stringify({ machines: [], extra: true }), { status: 200 })) as unknown as typeof fetch,
    })).rejects.toBeInstanceOf(MachineControlPlaneError);
  });

  it('surfaces explicit transient Server-restart hint on 403 turn_authority_invalidated and bare 403, redacting tokens without masking other denials', async () => {
    await expect(listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'forbidden', reason: 'turn_authority_invalidated' })),
    })).rejects.toMatchObject({
      name: 'MachineControlPlaneError',
      kind: 'http_status',
      details: { status: 403, serverError: 'forbidden', serverReason: 'turn_authority_invalidated' },
      message: expect.stringMatching(/http_403.*turn_authority_invalidated.*Server restart/),
    });

    await expect(listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'forbidden' })),
    })).rejects.toMatchObject({
      name: 'MachineControlPlaneError',
      kind: 'http_status',
      details: { status: 403, serverError: 'forbidden' },
      message: expect.stringMatching(/http_403.*possible transient interruption.*Server restart/),
    });

    const bare403 = await listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'forbidden' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(bare403.message).not.toContain('NOT a permanent permission block');

    const permDenied = await listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'forbidden', reason: 'permission_denied' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(permDenied.details?.serverReason).toBe('permission_denied');
    expect(permDenied.message).toContain('machines API returned http_403 (permission_denied)');
    expect(permDenied.message).toContain('waiting will not help');
    expect(permDenied.message).not.toContain('Server restart');
    expect(permDenied.message).not.toContain('transient interruption');

    const tokenErr = await listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'forbidden trg_secret123456', reason: 'turn_authority_invalidated' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(tokenErr.message).not.toContain('trg_secret123456');
    expect(tokenErr.details?.serverError).toBeUndefined();

    const proseLeak = await listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'upstream_secret_prose_leak', reason: 'arbitrary_unknown_reason' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(proseLeak.message).not.toContain('upstream_secret_prose_leak');
    expect(proseLeak.message).not.toContain('arbitrary_unknown_reason');
    expect(proseLeak.details?.serverError).toBeUndefined();
    expect(proseLeak.details?.serverReason).toBeUndefined();

    const sharedHostErr = await listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(sharedHostErr.message).toContain('machines API returned http_403 (shared_host_daemon_authority_required)');
    expect(sharedHostErr.message).toContain('start a fresh normal user message/turn');
    expect(sharedHostErr.message).not.toContain('Server restart');

    const privateBlockedErr = await listMachines({
      ...opts,
      fetchImpl: raw(403, JSON.stringify({ error: 'private_device_blocked_for_host', reason: 'target_forbidden' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(privateBlockedErr.details?.serverReason).toBe('target_forbidden');
    expect(privateBlockedErr.details?.serverError).toBe('private_device_blocked_for_host');
    expect(privateBlockedErr.message).toContain('machines API returned http_403 (private_device_blocked_for_host)');
    expect(privateBlockedErr.message).toContain('waiting will not help');
    expect(privateBlockedErr.message).not.toContain('Server restart');
  });

  it('propagates AUTHORITY_DENIAL_HEADER on execRemote without disturbing generic scoped_auth or unknown-envelope fail-closed dispatch uncertainty', async () => {
    const confirmed = await execRemote({
      serverUrl: 'https://relay.example',
      sourceServerId: 'src',
      sourceToken: 'tok',
      targetServerId: 'tgt',
      command: 'pwd',
      fetchImpl: (async () => new Response(JSON.stringify(
        encodeMachineExecHttpEnvelope('not_dispatched', undefined, 'scoped_auth'),
      ), {
        status: 403,
        headers: { 'x-imcodes-authority-denial': 'turn_authority_invalidated' },
      })) as unknown as typeof fetch,
    });
    const { classifyAuthorityDetails } = await import('../../src/daemon/machine-exec-client.js');
    expect(confirmed).toEqual({ outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403, authorityInvalidated: true });

    const generic = await execRemote({
      serverUrl: 'https://relay.example',
      sourceServerId: 'src',
      sourceToken: 'tok',
      targetServerId: 'tgt',
      command: 'pwd',
      fetchImpl: (async () => new Response(JSON.stringify(
        encodeMachineExecHttpEnvelope('not_dispatched', undefined, 'scoped_auth'),
      ), { status: 403 })) as unknown as typeof fetch,
    });
    expect(generic).toEqual({ outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403 });

    // Non-403 status (401/500/429) must NEVER propagate authorityInvalidated or turn-invalidation classification
    const non403WithHeader = await execRemote({
      ...base,
      command: 'pwd',
      fetchImpl: (async () => new Response(JSON.stringify(
        encodeMachineExecHttpEnvelope('not_dispatched', undefined, 'scoped_auth'),
      ), {
        status: 401,
        headers: { 'x-imcodes-authority-denial': 'turn_authority_invalidated' },
      })) as unknown as typeof fetch,
    });
    expect(non403WithHeader).toEqual({ outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 401 });
    expect(classifyAuthorityDetails({ status: 500, serverReason: 'turn_authority_invalidated', authorityInvalidatedHeader: true })).toBe('none');
    expect(classifyAuthorityDetails({ status: 401, serverReason: 'scoped_auth' })).toBe('none');
    expect(classifyAuthorityDetails({ serverReason: 'turn_authority_invalidated' })).toBe('none');

    const indeterminate = await execRemote({
      serverUrl: 'https://relay.example',
      sourceServerId: 'src',
      sourceToken: 'tok',
      targetServerId: 'tgt',
      command: 'pwd',
      fetchImpl: raw(403, JSON.stringify({ error: 'upstream secret error' })),
    });
    expect(indeterminate.outcome).toBe('dispatched_no_result');
    expect(indeterminate.diagnostic).toMatch(/HTTP 403.*possible transient interruption.*verify remote state before repeating/);
    expect(indeterminate.diagnostic).not.toContain('upstream secret error');
    expect(indeterminate.diagnostic).not.toContain('NOT a permanent permission block');

    const nonJson403 = await execRemote({
      serverUrl: 'https://relay.example',
      sourceServerId: 'src',
      sourceToken: 'tok',
      targetServerId: 'tgt',
      command: 'pwd',
      fetchImpl: raw(403, 'Forbidden'),
    });
    expect(nonJson403.outcome).toBe('dispatched_no_result');
    expect(nonJson403.diagnostic).toMatch(/HTTP 403.*possible transient interruption.*verify remote state before repeating/);

    const explicitPolicy403 = await execRemote({
      serverUrl: 'https://relay.example',
      sourceServerId: 'src',
      sourceToken: 'tok',
      targetServerId: 'tgt',
      command: 'pwd',
      fetchImpl: raw(403, JSON.stringify({ error: 'private_device_blocked_for_host', reason: 'target_forbidden' })),
    });
    expect(explicitPolicy403.outcome).toBe('dispatched_no_result');
    expect(explicitPolicy403.diagnostic).toContain('private_device_blocked_for_host');
    expect(explicitPolicy403.diagnostic).toContain('verify remote state before repeating');
    expect(explicitPolicy403.diagnostic).not.toContain('Server restart');

    const badGateway = await execRemote({
      serverUrl: 'https://relay.example',
      sourceServerId: 'src',
      sourceToken: 'tok',
      targetServerId: 'tgt',
      command: 'pwd',
      fetchImpl: raw(502, 'Bad Gateway'),
    });
    expect(badGateway.outcome).toBe('dispatched_no_result');
    expect(badGateway.diagnostic).toContain('HTTP 502');
    expect(badGateway.diagnostic).toContain('wait briefly and retry');
    expect(badGateway.diagnostic).toContain('verify remote state before repeating');
  });

  it('adds clear wait/retry vs permission diagnostics for non-envelope 429/5xx/401 and transport errors while preserving dispatched_no_result and token redaction', async () => {
    const rateLimited = await execRemote({
      ...base,
      command: 'pwd',
      fetchImpl: raw(429, JSON.stringify({ error: 'rate_limited' })),
    });
    expect(rateLimited.outcome).toBe('dispatched_no_result');
    expect(rateLimited.diagnostic).toMatch(/HTTP 429 \(rate_limited\).*wait briefly before retrying.*verify remote state before repeating/);

    const svcUnavailable = await execRemote({
      ...base,
      command: 'pwd',
      fetchImpl: raw(503, JSON.stringify({ error: 'service_unavailable' })),
    });
    expect(svcUnavailable.outcome).toBe('dispatched_no_result');
    expect(svcUnavailable.diagnostic).toMatch(/HTTP 503 \(service_unavailable\).*wait briefly and retry.*verify remote state before repeating/);

    const unauth = await execRemote({
      ...base,
      command: 'pwd',
      fetchImpl: raw(401, JSON.stringify({ error: 'unauthorized' })),
    });
    expect(unauth.outcome).toBe('dispatched_no_result');
    expect(unauth.diagnostic).toMatch(/HTTP 401 \(unauthorized\).*waiting will not help.*verify remote state before repeating/);

    const transportErr = await execRemote({
      ...base,
      command: 'pwd',
      fetchImpl: (async () => {
        throw new Error('connect ETIMEDOUT imta_super_secret_token');
      }) as unknown as typeof fetch,
    });
    expect(transportErr.outcome).toBe('dispatched_no_result');
    expect(transportErr.diagnostic).toContain('wait briefly and retry');
    expect(transportErr.diagnostic).toContain('verify remote state before repeating');
    expect(transportErr.diagnostic).not.toContain('imta_super_secret_token');

    const list503 = await listMachines({
      ...base,
      fetchImpl: raw(503, JSON.stringify({ error: 'service_unavailable' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(list503.message).toMatch(/http_503 \(service_unavailable\).*wait briefly and retry/);

    const list429 = await listMachines({
      ...base,
      fetchImpl: raw(429, JSON.stringify({ error: 'rate_limited' })),
    }).catch((e) => e as MachineControlPlaneError);
    expect(list429.message).toMatch(/http_429 \(rate_limited\).*wait briefly before retrying/);

    const listTransport = await listMachines({
      ...base,
      fetchImpl: (async () => {
        throw new Error('socket hang up Bearer secret-bearer-123');
      }) as unknown as typeof fetch,
    }).catch((e) => e as MachineControlPlaneError);
    expect(listTransport.kind).toBe('transport');
    expect(listTransport.message).toContain('wait briefly and retry');
    expect(listTransport.message).not.toContain('secret-bearer-123');
  });

  it('wires long HTTP deadlines and server relay/HTTP timeout caps for 1800s–3600s execution', async () => {
    const {
      MACHINE_HTTP_CLIENT_BUFFER_MS,
      MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS,
      withLongMachineHttpDeadline,
    } = await import('../../src/daemon/machine-exec-client.js');
    const { computerUseCall } = await import('../../src/daemon/computer-use-client.js');
    const { encodeComputerUseHttpEnvelope } = await import('../../shared/computer-use.js');

    expect(MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS).toBe(3_660_000);
    expect(MACHINE_HTTP_CLIENT_BUFFER_MS).toBe(45_000);

    let capturedSignal: AbortSignal | undefined;
    const cuRes = await computerUseCall({
      serverUrl: 'http://127.0.0.1:19100',
      sourceServerId: 'src-1',
      sourceToken: 'tok-1',
      targetServerId: 'tgt-1',
      tool: 'shell_session1',
      timeoutMs: 3_600_000,
      fetchImpl: (async (_u, init) => {
        capturedSignal = init?.signal ?? undefined;
        return new Response(JSON.stringify(encodeComputerUseHttpEnvelope('completed', {
          correlationId: 'cu-12345678',
          ok: true,
          tool: 'shell_session1',
          content: [{ type: 'text', text: 'ok' }],
          durationMs: 10,
        })), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(cuRes.outcome).toBe('completed');
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // Fake-timer proof that withLongMachineHttpDeadline does NOT abort at 300s and fires only at deadlineMs
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      let releaseRun!: () => void;
      const pending = withLongMachineHttpDeadline(1_845_000, undefined, (signal) => {
        seenSignal = signal;
        return new Promise<string>((resolve) => {
          releaseRun = () => resolve(signal.aborted ? 'aborted' : 'ok');
        });
      });
      await vi.advanceTimersByTimeAsync(1_844_999);
      expect(seenSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(seenSignal?.aborted).toBe(true);
      releaseRun();
      await expect(pending).resolves.toBe('aborted');
    } finally {
      vi.useRealTimers();
    }

    // Real node:http default transport (no fetchImpl injected, zero external undici dependency)
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url?.startsWith('/api/machine/computer-use')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(encodeComputerUseHttpEnvelope('completed', {
            correlationId: 'cu-node-http-1',
            ok: true,
            tool: 'shell_session1',
            content: [{ type: 'text', text: 'native-http-ok' }],
            durationMs: 12,
          })));
          return;
        }
        if (req.url?.startsWith('/status-204')) {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url?.startsWith('/status-205')) {
          res.writeHead(205);
          res.end();
          return;
        }
        if (req.url?.startsWith('/status-304')) {
          res.writeHead(304);
          res.end();
          return;
        }
        if (req.url?.startsWith('/non-envelope-502')) {
          res.writeHead(502, { 'content-type': 'text/plain' });
          res.end('Bad Gateway');
          return;
        }
        if (req.url?.startsWith('/silent')) {
          // Hold request open without responding to verify client AbortSignal tears down real socket
          return;
        }
        if (req.headers.accept === MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE) {
          res.writeHead(200, { 'content-type': MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE });
          res.write(`${JSON.stringify(encodeMachineExecHttpStreamChunk({ seq: 0, stream: 'stdout', chunk: 'stream-' }))}\n`);
          res.end(`${JSON.stringify(encodeMachineExecHttpStreamResult(encodeMachineExecHttpEnvelope('completed', { ...completed, stdout: 'stream-done' })))}\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(encodeMachineExecHttpEnvelope('completed', {
          ...completed,
          stdout: 'native-exec-ok',
        })));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as { port: number };
      const realServerUrl = `http://127.0.0.1:${address.port}`;
      const nativeCu = await computerUseCall({
        serverUrl: realServerUrl,
        sourceServerId: 'src-1',
        sourceToken: 'tok-1',
        targetServerId: 'tgt-1',
        tool: 'shell_session1',
      });
      expect(nativeCu.outcome).toBe('completed');
      expect(nativeCu.result?.content[0]?.text).toBe('native-http-ok');

      const nativeExec = await execRemote({
        ...base,
        serverUrl: realServerUrl,
        command: 'echo ok',
      });
      expect(nativeExec.outcome).toBe('completed');
      expect(nativeExec.stdout).toBe('native-exec-ok');

      const streamedChunks: string[] = [];
      const nativeExecStream = await execRemote({
        ...base,
        serverUrl: realServerUrl,
        command: 'echo stream',
        onOutput: (chunk) => { streamedChunks.push(chunk.chunk); },
      });
      expect(nativeExecStream.outcome).toBe('completed');
      expect(nativeExecStream.stdout).toBe('stream-done');
      expect(streamedChunks).toEqual(['stream-']);

      const { postLongMachineJsonWithNodeHttp } = await import('../../src/daemon/machine-exec-client.js');
      await expect(
        withLongMachineHttpDeadline(50, undefined, (signal) =>
          postLongMachineJsonWithNodeHttp(`${realServerUrl}/silent`, { 'content-type': 'application/json' }, '{}', signal)),
      ).rejects.toThrow();

      // Standard null-body (204/205/304) and non-envelope (502) responses must resolve cleanly as indeterminate on both clients
      for (const path of ['/status-204', '/status-205', '/status-304', '/non-envelope-502']) {
        const execNoBody = await execRemote({
          ...base,
          serverUrl: `${realServerUrl}${path}`,
          command: 'echo ok',
        });
        expect(execNoBody.outcome, path).toBe('dispatched_no_result');

        const cuNoBody = await computerUseCall({
          serverUrl: `${realServerUrl}${path}`,
          sourceServerId: 'src-1',
          sourceToken: 'tok-1',
          targetServerId: 'tgt-1',
          tool: 'shell_session1',
        });
        expect(cuNoBody.outcome, path).toBe('dispatched_no_result');
      }

      // Counterexample: response adaptation error (e.g. invalid status code) inside req.on('response') must reject cleanly & destroy streams instead of throwing out of event listener
      const { EventEmitter } = await import('node:events');
      const { PassThrough } = await import('node:stream');
      const fakeReq = Object.assign(new EventEmitter(), {
        destroyed: false,
        setTimeout: vi.fn(),
        end: () => {
          const brokenRes = Object.assign(new PassThrough(), {
            statusCode: 999,
            statusMessage: 'Broken',
            headers: {},
          });
          fakeReq.emit('response', brokenRes);
          expect(brokenRes.destroyed).toBe(true);
        },
        destroy: function () { this.destroyed = true; return this; },
      });
      await expect(
        postLongMachineJsonWithNodeHttp(
          `${realServerUrl}/broken`,
          { 'content-type': 'application/json' },
          '{}',
          new AbortController().signal,
          () => fakeReq as unknown as import('node:http').ClientRequest,
        ),
      ).rejects.toThrow();
      expect(fakeReq.destroyed).toBe(true);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
