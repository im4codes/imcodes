import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IMCODES_SESSION_ENV } from '../../shared/imcodes-send.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { PORT_FORWARD_TRANSPORT, type PortForwardTunnelSummary } from '../../shared/port-forward.js';
import { SEND_COMMAND_HOOK_PATH } from '../../shared/send-command-mode.js';
import {
  ImcodesClient,
  ImcodesIndeterminateError,
  ImcodesSdkError,
  ImcodesTimeoutError,
  createImcodesClient,
  imcodes,
} from '../../src/sdk/index.js';
import type { DaemonMachineToolDepsOverrides } from '../../src/daemon/machine-mcp-deps.js';

const sampleTunnel: PortForwardTunnelSummary = {
  tunnelId: 'tun_sdk_0123456789',
  listenNode: 'self',
  listenServerId: 'srv_full',
  listenHost: '127.0.0.1',
  listenPort: 19090,
  localEndpoint: '127.0.0.1:19090',
  targetNode: '4668926325',
  targetServerId: 'srv_ctl',
  targetNodeId: '4668926325',
  targetHost: '127.0.0.1',
  targetPort: 9090,
  transportMode: PORT_FORWARD_TRANSPORT.DIRECT_TCP,
  activeConnections: 0,
  bytesSent: 0,
  bytesReceived: 0,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_001_800_000,
  label: 'metrics',
};

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TypeScript SDK (imcodes/sdk)', () => {
  it('exposes lazy default client and delegates all remote methods with strict types', async () => {
    expect(imcodes).toBeInstanceOf(ImcodesClient);

    const listMachines = vi.fn(async () => [
      { name: '4668926325', online: true, execEnabled: true, role: 'controlled' as const },
    ]);
    const execRemote = vi.fn(async () => ({
      outcome: 'completed' as const,
      ok: true,
      exitCode: 0,
      stdout: 'hello\n',
      stderr: '',
    }));
    const execRemoteList = vi.fn(async () => ({
      ok: true as const,
      workloads: [{ id: 'wl-1', state: 'running', commandPreview: 'sleep 10' }],
    }));
    const execRemoteStop = vi.fn(async () => ({
      ok: true as const,
      stopped: ['wl-1'],
      notFound: [],
    }));
    const sendFileToMachine = vi.fn(async () => ({
      ok: true as const,
      size: 42,
      attachmentId: 'att-1',
      transport: 'direct_p2p' as const,
      remotePath: '/tmp/a.txt',
    }));
    const fetchFileFromMachine = vi.fn(async () => ({
      ok: true as const,
      size: 99,
      attachmentId: 'att-2',
      transport: 'relay' as const,
      destinationPath: '/local/b.txt',
    }));
    const portForwardOpen = vi.fn(async () => ({ ok: true as const, tunnel: sampleTunnel }));
    const portForwardList = vi.fn(async () => ({ ok: true as const, tunnels: [sampleTunnel] }));
    const portForwardClose = vi.fn(async () => ({
      ok: true as const,
      closedCount: 1,
      closedTunnelIds: [sampleTunnel.tunnelId],
    }));
    const computerUseCall = vi.fn(async () => ({
      outcome: 'completed' as const,
      result: {
        ok: true,
        content: [{ type: 'text' as const, text: JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }) }],
      },
    }));
    const runCloudDocsCli = vi.fn(async () => ({
      exitCode: 0,
      stdout: '{"docs":[]}',
      stderr: '',
      data: { docs: [] },
    }));
    const postToHookServer = vi.fn(async () => ({
      ok: true,
      target: 'deck_proj_brain',
      dispatchId: 'dsp_1',
      messageId: 'msg_1',
    }));

    const client = createImcodesClient({
      env: {},
      homeDir: '/scoped/home',
      loadSharedMachineAuthority: async () => null,
      createDaemonMachineToolDeps: () => ({
        listMachines,
        execRemote,
        execRemoteList,
        execRemoteStop,
        sendFileToMachine,
        fetchFileFromMachine,
        portForwardOpen,
        portForwardList,
        portForwardClose,
        computerUseCall,
      }),
      runCloudDocsCli,
      resolveLiveHookPort: async () => 51999,
      postToHookServer,
      detectSenderSession: async () => 'deck_proj_w1',
    });

    const found = await client.machines({ includeOffline: true });
    expect(found).toHaveLength(1);
    expect(listMachines).toHaveBeenCalledWith({ includeOffline: true });

    const execRes = await client.exec('4668926325', 'echo hello', { shell: 'bash', timeoutMs: 5000 });
    expect(execRes).toMatchObject({ ok: true, exitCode: 0, stdout: 'hello\n', stderr: '' });

    expect(await client.execList('4668926325')).toMatchObject({ ok: true, workloads: [{ id: 'wl-1' }] });
    expect(await client.execStop('4668926325', { workload: 'wl-1' })).toEqual({ ok: true, stopped: ['wl-1'], notFound: [] });

    expect(await client.fileSend('4668926325', '/local/a.txt')).toEqual({
      ok: true,
      machine: '4668926325',
      remotePath: '/tmp/a.txt',
      size: 42,
      transport: 'direct_p2p',
      attachmentId: 'att-1',
    });
    expect(await client.fileFetch('4668926325', '/tmp/b.txt', '/local/b.txt', { overwrite: true })).toEqual({
      ok: true,
      machine: '4668926325',
      destinationPath: '/local/b.txt',
      size: 99,
      transport: 'relay',
      attachmentId: 'att-2',
    });

    expect(await client.portForwardOpen({ targetNode: '4668926325', targetPort: 9090 })).toEqual(sampleTunnel);
    expect(await client.portForwardList({ node: '4668926325' })).toEqual([sampleTunnel]);
    expect(await client.portForwardClose({ tunnelId: sampleTunnel.tunnelId })).toEqual({
      ok: true,
      closedCount: 1,
      closedTunnelIds: [sampleTunnel.tunnelId],
    });

    await client.rcuShellSession1('4668926325', 'Get-Date', { timeoutMs: 10_000, check: true });
    expect(computerUseCall).toHaveBeenCalledWith({
      machine: '4668926325',
      tool: 'shell_session1',
      arguments: { command: 'Get-Date' },
      timeoutMs: 10_000,
    });
    expect(client.rcuDocs('overview')).toContain('Computer Use');

    const docsRes = await client.cloudDocs(['list', '--json']);
    expect(docsRes.exitCode).toBe(0);
    expect(runCloudDocsCli).toHaveBeenCalledWith(
      ['list', '--json', '--home', '/scoped/home'],
      expect.objectContaining({ env: {} }),
    );

    // Ordinary reply + files send hits `/send`
    const replyRes = await client.send('deck_proj_brain', 'hi', { reply: true, files: ['/tmp/a.txt'] });
    expect(replyRes).toMatchObject({ ok: true, dispatchId: 'dsp_1', messageId: 'msg_1' });
    expect(postToHookServer).toHaveBeenCalledWith(
      51999,
      '/send',
      expect.objectContaining({
        from: 'deck_proj_w1',
        to: 'deck_proj_brain',
        message: 'hi',
        reply: true,
        files: ['/tmp/a.txt'],
      }),
      {},
      expect.objectContaining({ strictStatus: true }),
    );

    // Command-mode send hits `/send-command` with trimmed text and no reply/files
    postToHookServer.mockClear();
    const cmdRes = await client.send('deck_proj_brain', '  /stop  ', { command: true, force: true });
    expect(cmdRes).toMatchObject({ ok: true, dispatchId: 'dsp_1', messageId: 'msg_1' });
    expect(postToHookServer).toHaveBeenCalledWith(
      51999,
      SEND_COMMAND_HOOK_PATH,
      { from: 'deck_proj_w1', to: 'deck_proj_brain', message: '/stop', force: true, depth: 0 },
      {},
      expect.objectContaining({ strictStatus: true }),
    );

    // Invalid command-mode combinations fail closed before hitting hook server
    postToHookServer.mockClear();
    await expect(client.send('deck_proj_brain', '/stop', { command: true, reply: true }))
      .rejects.toBeInstanceOf(ImcodesSdkError);
    await expect(client.send('deck_proj_brain', '/stop', { command: true, files: ['/tmp/a.txt'] }))
      .rejects.toBeInstanceOf(ImcodesSdkError);
    await expect(client.send('deck_proj_brain', '   ', { command: true }))
      .rejects.toBeInstanceOf(ImcodesSdkError);
    expect(postToHookServer).not.toHaveBeenCalled();
  });

  it('throws typed errors on exec check=true and bounds execMany concurrency', async () => {
    let active = 0;
    let peak = 0;
    const client = createImcodesClient({
      env: {},
      loadSharedMachineAuthority: async () => null,
      createDaemonMachineToolDeps: () => ({
        execRemote: async ({ machine, command }) => {
          if (command === 'timeout') {
            return { outcome: 'node_timeout' as const, ok: false, timedOut: true, error: 'timed out' };
          }
          if (command === 'indeterminate') {
            return { outcome: 'dispatched_no_result' as const, ok: false, diagnostic: 'lost link' };
          }
          if (command === 'fail') {
            return { outcome: 'completed' as const, ok: false, exitCode: 2, stdout: '', stderr: 'bad' };
          }
          if (machine === 'm-throw') {
            throw new ImcodesSdkError('boom', { reason: MCP_ERROR_REASONS.EXEC_OFFLINE });
          }
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return { outcome: 'completed' as const, ok: true, exitCode: 0, stdout: machine, stderr: '' };
        },
      }),
    });

    await expect(client.exec('m1', 'timeout', { check: true })).rejects.toBeInstanceOf(ImcodesTimeoutError);
    await expect(client.exec('m1', 'indeterminate', { check: true })).rejects.toBeInstanceOf(ImcodesIndeterminateError);
    await expect(client.exec('m1', 'fail', { check: true })).rejects.toBeInstanceOf(ImcodesSdkError);

    const many = await client.execMany(
      ['m1', 'm2', 'm3', 'm4', 'm5', 'm-throw'],
      'uptime',
      { concurrency: 2 },
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(many.m1).toMatchObject({ ok: true, stdout: 'm1' });
    expect(many['m-throw']).toMatchObject({ ok: false, outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.EXEC_OFFLINE });

    await expect(client.execMany(['m1'], 'uptime', { concurrency: 0 })).rejects.toBeInstanceOf(ImcodesSdkError);
  });

  it('closes tunnel in withPortForward on both normal return and exception without masking body error', async () => {
    const portForwardOpen = vi.fn(async () => ({ ok: true as const, tunnel: sampleTunnel }));
    const portForwardClose = vi.fn(async () => ({
      ok: true as const,
      closedCount: 1,
      closedTunnelIds: [sampleTunnel.tunnelId],
    }));

    const client = createImcodesClient({
      env: {},
      loadSharedMachineAuthority: async () => null,
      createDaemonMachineToolDeps: () => ({ portForwardOpen, portForwardClose }),
    });

    const value = await client.withPortForward({ targetNode: '4668926325', targetPort: 9090 }, async (t) => {
      expect(t.listenPort).toBe(19090);
      return 42;
    });
    expect(value).toBe(42);
    expect(portForwardClose).toHaveBeenCalledTimes(1);

    portForwardClose.mockRejectedValueOnce(new Error('close failed too'));
    await expect(
      client.withPortForward({ targetNode: '4668926325', targetPort: 9090 }, async () => {
        throw new Error('original body error');
      }),
    ).rejects.toThrow('original body error');
    expect(portForwardClose).toHaveBeenCalledTimes(2);

    // Aborting caller signal after open succeeds MUST NOT abort cleanup close!
    const controller = new AbortController();
    let capturedCloseOpts: { tunnelId?: string; signal?: AbortSignal } | undefined;
    portForwardClose.mockImplementationOnce(async (opts: { tunnelId?: string; signal?: AbortSignal }) => {
      capturedCloseOpts = opts;
      if (opts.signal?.aborted) {
        throw new Error('cleanup close was aborted!');
      }
      return { ok: true as const, closedCount: 1, closedTunnelIds: [sampleTunnel.tunnelId] };
    });
    await expect(
      client.withPortForward(
        { targetNode: '4668926325', targetPort: 9090, signal: controller.signal },
        async () => {
          controller.abort(new Error('caller cancelled'));
          throw new Error('body cancelled');
        },
      ),
    ).rejects.toThrow('body cancelled');
    expect(portForwardClose).toHaveBeenCalledTimes(3);
    expect(capturedCloseOpts?.tunnelId).toBe(sampleTunnel.tunnelId);
    expect(capturedCloseOpts?.signal).toBeUndefined();
  });

  it('enforces managed-session fail-closed authority even when homeDir is overridden', async () => {
    const home = mkdtempSync(join(tmpdir(), 'imc-ts-sdk-'));
    tempDirs.push(home);
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      serverId: 'srv_bypass_attempt',
      token: 'tok_bypass_attempt',
      workerUrl: 'http://127.0.0.1:1',
    }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const client = createImcodesClient({
      homeDir: home,
      env: { [IMCODES_SESSION_ENV]: 'deck_proj_w1' },
    });

    await expect(client.machines()).rejects.toThrow('shared_machine_authority_incomplete_session_context');
    await expect(client.rcu('local', 'shell_session1', { arguments: { command: 'echo x' } }))
      .rejects.toThrow('shared_machine_authority_incomplete_session_context');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Verify local RCU is blocked during participant turns
    let capturedParticipantCheck: (() => Promise<boolean>) | undefined;
    const participantClient = createImcodesClient({
      env: {},
      loadSharedMachineAuthority: async () => 'auth-tok',
      participantTurnRequired: async () => true,
      isOwnerTurnAuthority: async () => false,
      createDaemonMachineToolDeps: (overrides: DaemonMachineToolDepsOverrides) => {
        capturedParticipantCheck = overrides.participantTurnRequired;
        return {
          computerUseCall: async () => ({ outcome: 'not_dispatched' as const, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN }),
        };
      },
    });
    const res = await participantClient.rcu('local', 'shell_session1', { arguments: { command: 'id' } });
    expect(res.outcome).toBe('not_dispatched');
    expect(await capturedParticipantCheck?.()).toBe(true);
  });

  it('decodes real shell_session1 content[0].text payloads for check=true (0, non-zero, completed 124, timedOut)', async () => {
    const mkShellRes = (payload: Record<string, unknown>) => ({
      outcome: 'completed' as const,
      result: {
        ok: true,
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
      },
    });
    const computerUseCall = vi.fn(async ({ arguments: args }: { arguments?: Record<string, unknown> }) => {
      const cmd = String(args?.command ?? '');
      if (cmd === 'OK') return mkShellRes({ exitCode: 0, stdout: 'fine', stderr: '', timedOut: false });
      if (cmd === 'NONZERO') return mkShellRes({ exitCode: 2, stdout: '', stderr: 'bad', timedOut: false });
      if (cmd === 'EXIT_124') return mkShellRes({ exitCode: 124, stdout: 'inner-timeout', stderr: '', timedOut: false });
      if (cmd === 'TIMED_OUT') return mkShellRes({ exitCode: null, stdout: 'partial', stderr: '', timedOut: true, error: 'shell timeout' });
      return mkShellRes({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
    });

    const client = createImcodesClient({
      env: {},
      loadSharedMachineAuthority: async () => null,
      createDaemonMachineToolDeps: () => ({ computerUseCall }),
    });

    const okRes = await client.rcuShellSession1('4668926325', 'OK', { check: true });
    expect(okRes.outcome).toBe('completed');

    // Non-zero command exit with outer result.ok=true must reject with exitCode=2 (NOT timeout)
    await expect(client.rcuShellSession1('4668926325', 'NONZERO', { check: true }))
      .rejects.toMatchObject({ name: 'ImcodesSdkError', exitCode: 2, stderr: 'bad' });

    // Completed command returning exitCode=124 (timedOut=false) must NOT be misclassified as ImcodesTimeoutError
    await expect(client.rcuShellSession1('4668926325', 'EXIT_124', { check: true }))
      .rejects.toMatchObject({ name: 'ImcodesSdkError', exitCode: 124, stdout: 'inner-timeout' });

    // Real timedOut=true inside content[0].text MUST raise ImcodesTimeoutError
    await expect(client.rcuShellSession1('4668926325', 'TIMED_OUT', { check: true }))
      .rejects.toBeInstanceOf(ImcodesTimeoutError);
  });
});
