import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  PORT_FORWARD_API_PATH,
  PORT_FORWARD_LIMITS,
  PORT_FORWARD_TRANSPORT,
  PORT_FORWARD_TRANSPORT_PREF,
  type PortForwardTunnelSummary,
} from '../../shared/port-forward.js';
import { IMCODES_SESSION_ENV } from '../../shared/imcodes-send.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../shared/session-resource-lifecycle.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../shared/hook-session-credential.js';
import { IMCODES_DAEMON_SESSION_NAME_ENV } from '../../shared/memory-mcp-env.js';
import { runFullPortForwardCli } from '../../src/cli/port-forward.js';
import { createProgram } from '../../src/cli.js';
import type { DaemonMachineToolDepsOverrides } from '../../src/daemon/machine-mcp-deps.js';

const sampleTunnel: PortForwardTunnelSummary = {
  tunnelId: 'tun_0123456789abcdef',
  listenNode: 'self',
  listenServerId: 'srv_full_1',
  listenHost: '127.0.0.1',
  listenPort: 18080,
  localEndpoint: '127.0.0.1:18080',
  targetNode: '4668926325',
  targetServerId: 'srv_ctl_1',
  targetNodeId: '4668926325',
  targetHost: '127.0.0.1',
  targetPort: 8080,
  transportMode: PORT_FORWARD_TRANSPORT.DIRECT_TCP,
  activeConnections: 1,
  bytesSent: 128,
  bytesReceived: 256,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_001_800_000,
  label: 'dev-api',
};

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imc-pf-cli-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('runFullPortForwardCli', () => {
  it('prints usage for --help/-h (exit 0) and no args (exit 1)', async () => {
    const helpRes = await runFullPortForwardCli(['--help']);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('port-forward open');
    expect(helpRes.stdout).toContain('port-forward list');
    expect(helpRes.stdout).toContain('port-forward close');
    expect(helpRes.stdout).toContain('port-forward identity');
    expect(helpRes.stdout).toContain('port-forward trust add');

    const shortHelpRes = await runFullPortForwardCli(['-h']);
    expect(shortHelpRes.exitCode).toBe(0);
    expect(shortHelpRes.stdout).toContain('port-forward open');

    const emptyRes = await runFullPortForwardCli([]);
    expect(emptyRes.exitCode).toBe(1);
    expect(emptyRes.stdout).toContain('port-forward open');

    const unknownRes = await runFullPortForwardCli(['bogus']);
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain('Unknown port-forward subcommand');

    const unknownJsonRes = await runFullPortForwardCli(['bogus', '--json']);
    expect(unknownJsonRes.exitCode).toBe(1);
    expect(JSON.parse(unknownJsonRes.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
  });

  it('opens a tunnel with all optional flags in human and --json modes', async () => {
    const portForwardOpen = vi.fn(async () => ({ ok: true as const, tunnel: sampleTunnel }));
    const streamed: string[] = [];

    const humanRes = await runFullPortForwardCli([
      'open',
      '4668926325',
      '8080',
      '--listen-port', '18080',
      '--listen-node', 'self',
      '--target-host', '127.0.0.1',
      '--ttl', '600',
      '--transport', 'p2p_only',
      '--label', 'dev-api',
    ], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardOpen }),
      stdout: (t) => streamed.push(t),
    });

    expect(humanRes.exitCode).toBe(0);
    expect(portForwardOpen).toHaveBeenCalledWith({
      targetNode: '4668926325',
      targetPort: 8080,
      listenPort: 18080,
      listenNode: 'self',
      targetHost: '127.0.0.1',
      ttlSeconds: 600,
      transport: PORT_FORWARD_TRANSPORT_PREF.P2P_ONLY,
      label: 'dev-api',
    });
    expect(humanRes.stdout).toContain(sampleTunnel.tunnelId);
    expect(humanRes.stdout).toContain('127.0.0.1:18080');
    expect(humanRes.stdout).toContain('4668926325');
    expect(humanRes.stdout).toContain('direct_tcp');
    expect(humanRes.stdout).toContain(new Date(sampleTunnel.expiresAt).toISOString());
    expect(streamed.join('')).toBe(humanRes.stdout);

    const jsonRes = await runFullPortForwardCli([
      'open',
      '4668926325',
      '8080',
      '--json',
    ], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardOpen }),
    });
    expect(jsonRes.exitCode).toBe(0);
    expect(JSON.parse(jsonRes.stdout)).toEqual({ ok: true, tunnel: sampleTunnel });
  });

  it('accepts literal -- values via explicit equals syntax while rejecting space-separated known flags', async () => {
    const portForwardOpen = vi.fn(async () => ({ ok: true as const, tunnel: sampleTunnel }));
    const eqRes = await runFullPortForwardCli(['open', '4668926325', '8080', '--label=--json'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardOpen }),
    });
    expect(eqRes.exitCode).toBe(0);
    expect(portForwardOpen).toHaveBeenCalledWith(expect.objectContaining({ label: '--json' }));
    expect(eqRes.stdout).toContain(sampleTunnel.tunnelId);
    expect(() => JSON.parse(eqRes.stdout)).toThrow();

    portForwardOpen.mockClear();
    const spaceRes = await runFullPortForwardCli(['open', '4668926325', '8080', '--label', '--json'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardOpen }),
    });
    expect(spaceRes.exitCode).toBe(1);
    expect(JSON.parse(spaceRes.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      error: 'Missing value for --label',
    });
    expect(portForwardOpen).not.toHaveBeenCalled();
  });

  it('propagates open failure reason and guidance cleanly in human and --json modes', async () => {
    const portForwardOpen = vi.fn(async () => ({
      ok: false as const,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: 'Host CLI Control disabled; enable cli_control_enabled in Settings',
    }));

    const jsonRes = await runFullPortForwardCli(['open', '4668926325', '8080', '--json'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardOpen }),
    });
    expect(jsonRes.exitCode).toBe(1);
    expect(JSON.parse(jsonRes.stdout)).toEqual({
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: 'Host CLI Control disabled; enable cli_control_enabled in Settings',
    });

    const humanRes = await runFullPortForwardCli(['open', '4668926325', '8080'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardOpen }),
    });
    expect(humanRes.exitCode).toBe(1);
    expect(humanRes.stderr).toContain('cli_control_enabled');
  });

  it('rejects invalid open arguments before contacting the server', async () => {
    const factory = vi.fn();
    const cases: string[][] = [
      ['open'],
      ['open', '4668926325'],
      ['open', '4668926325', '0'],
      ['open', '4668926325', '65536'],
      ['open', '4668926325', 'abc'],
      ['open', '4668926325', '-5'],
      ['open', '4668926325', '8080abc'],
      ['open', '4668926325', '8080', '--listen-port', '-1'],
      ['open', '4668926325', '8080', '--listen-port', '70000'],
      ['open', '4668926325', '8080', '--listen-port', '12.5'],
      ['open', '4668926325', '8080', '--ttl', String(PORT_FORWARD_LIMITS.MIN_TTL_SECONDS - 1)],
      ['open', '4668926325', '8080', '--ttl', String(PORT_FORWARD_LIMITS.MAX_TTL_SECONDS + 1)],
      ['open', '4668926325', '8080', '--transport', 'carrier_pigeon'],
      ['open', '4668926325', '8080', '--unknown-flag'],
      ['open', 'bad node!', '8080'],
      ['open', '4668926325', '8080', '--target-host', 'bad host!'],
      ['open', '4668926325', '8080', '--label', 'x'.repeat(PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH + 1)],
    ];

    for (const args of cases) {
      const res = await runFullPortForwardCli([...args, '--json'], {
        env: {},
        createDaemonMachineToolDeps: factory,
      });
      expect(res.exitCode, `args=${JSON.stringify(args)}`).toBe(1);
      const payload = JSON.parse(res.stdout) as { ok: boolean; reason: string };
      expect(payload.ok).toBe(false);
      expect(payload.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
    }

    const missingValRes = await runFullPortForwardCli(['open', '4668926325', '8080', '--listen-port'], {
      env: {},
      createDaemonMachineToolDeps: factory,
    });
    expect(missingValRes.exitCode).toBe(1);
    expect(missingValRes.stderr).toContain('Missing value for --listen-port');

    const missingValJsonRes = await runFullPortForwardCli(['open', '--json', '4668926325', '8080', '--listen-port'], {
      env: {},
      createDaemonMachineToolDeps: factory,
    });
    expect(missingValJsonRes.exitCode).toBe(1);
    expect(JSON.parse(missingValJsonRes.stdout)).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it('lists active tunnels (empty/populated, human/--json, --node filter)', async () => {
    const portForwardList = vi.fn(async () => ({ ok: true as const, tunnels: [] as PortForwardTunnelSummary[] }));

    const emptyRes = await runFullPortForwardCli(['list'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardList }),
    });
    expect(emptyRes.exitCode).toBe(0);
    expect(emptyRes.stdout).toBe('No active port forwards.\n');

    portForwardList.mockResolvedValueOnce({ ok: true, tunnels: [sampleTunnel] });
    const populatedRes = await runFullPortForwardCli(['list', '--node', '4668926325'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardList }),
    });
    expect(populatedRes.exitCode).toBe(0);
    expect(portForwardList).toHaveBeenLastCalledWith({ node: '4668926325' });
    expect(populatedRes.stdout).toContain(sampleTunnel.tunnelId);
    expect(populatedRes.stdout).toContain('18080');
    expect(populatedRes.stdout).toContain('dev-api');

    portForwardList.mockResolvedValueOnce({ ok: true, tunnels: [sampleTunnel] });
    const jsonRes = await runFullPortForwardCli(['list', '--json'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardList }),
    });
    expect(jsonRes.exitCode).toBe(0);
    expect(JSON.parse(jsonRes.stdout)).toEqual({ ok: true, tunnels: [sampleTunnel] });
  });

  it('closes tunnels by id or --all [--node] and rejects ambiguous combinations', async () => {
    const portForwardClose = vi.fn(async () => ({
      ok: true as const,
      closedCount: 1,
      closedTunnelIds: [sampleTunnel.tunnelId],
    }));

    const byIdRes = await runFullPortForwardCli(['close', sampleTunnel.tunnelId], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardClose }),
    });
    expect(byIdRes.exitCode).toBe(0);
    expect(portForwardClose).toHaveBeenLastCalledWith({ tunnelId: sampleTunnel.tunnelId });
    expect(byIdRes.stdout).toContain(`Closed 1 tunnel(s): ${sampleTunnel.tunnelId}.`);

    portForwardClose.mockResolvedValueOnce({
      ok: true,
      closedCount: 2,
      closedTunnelIds: ['tun_1', 'tun_2'],
    });
    const allNodeRes = await runFullPortForwardCli(['close', '--all', '--node', '4668926325', '--json'], {
      env: {},
      createDaemonMachineToolDeps: () => ({ portForwardClose }),
    });
    expect(allNodeRes.exitCode).toBe(0);
    expect(portForwardClose).toHaveBeenLastCalledWith({ all: true, node: '4668926325' });
    expect(JSON.parse(allNodeRes.stdout)).toEqual({
      ok: true,
      closedCount: 2,
      closedTunnelIds: ['tun_1', 'tun_2'],
    });

    const invalidCases: string[][] = [
      ['close'],
      ['close', 'tun_1', '--all'],
      ['close', '   ', '--all'],
      ['close', '', '--all'],
      ['close', 'tun_1', '--node', '4668926325'],
      ['close', '   ', '--node', '4668926325'],
      ['close', 'tun_1', 'tun_2'],
      ['close', ''],
      ['close', '   '],
    ];
    portForwardClose.mockClear();
    for (const args of invalidCases) {
      const res = await runFullPortForwardCli([...args, '--json'], {
        env: {},
        createDaemonMachineToolDeps: () => ({ portForwardClose }),
      });
      expect(res.exitCode, `args=${JSON.stringify(args)}`).toBe(1);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: false,
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });
    }
    expect(portForwardClose).not.toHaveBeenCalled();
  });

  it('rejects missing values followed by known options across open, list, close, identity, and trust with JSON errors', async () => {
    const factory = vi.fn();
    const runTrustCli = vi.fn();
    const missingValueCases: Array<{ args: string[]; expectedError: string }> = [
      { args: ['list', '--node', '--json'], expectedError: 'Missing value for --node' },
      { args: ['list', '--home', '--json'], expectedError: 'Missing value for --home' },
      { args: ['close', '--all', '--node', '--json'], expectedError: 'Missing value for --node' },
      { args: ['close', '--home', '--all', '--json'], expectedError: 'Missing value for --home' },
      { args: ['open', '4668926325', '8080', '--home', '--json'], expectedError: 'Missing value for --home' },
      { args: ['open', '4668926325', '8080', '--transport', '--json'], expectedError: 'Missing value for --transport' },
      { args: ['open', '4668926325', '8080', '--listen-port', '--json'], expectedError: 'Missing value for --listen-port' },
      { args: ['open', '4668926325', '8080', '--target-host', '--json'], expectedError: 'Missing value for --target-host' },
      { args: ['open', '4668926325', '8080', '--ttl', '--json'], expectedError: 'Missing value for --ttl' },
      { args: ['open', '4668926325', '8080', '--listen-node', '--json'], expectedError: 'Missing value for --listen-node' },
      { args: ['--home', '--json'], expectedError: 'Missing value for --home' },
      { args: ['--home', '   ', 'list', '--json'], expectedError: 'Missing value for --home' },
      { args: ['list', '--home=   ', '--json'], expectedError: 'Missing value for --home' },
      { args: ['identity', '--home', '--json'], expectedError: 'Missing value for --home' },
      { args: ['trust', 'list', '--home', '--json'], expectedError: 'Missing value for --home' },
    ];
    for (const { args, expectedError } of missingValueCases) {
      const res = await runFullPortForwardCli(args, {
        env: {},
        createDaemonMachineToolDeps: factory,
        runTrustCli,
      });
      expect(res.exitCode, `args=${JSON.stringify(args)}`).toBe(1);
      expect(JSON.parse(res.stdout), `args=${JSON.stringify(args)}`).toEqual({
        ok: false,
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        error: expectedError,
      });
    }
    expect(factory).not.toHaveBeenCalled();
    expect(runTrustCli).not.toHaveBeenCalled();
  });

  it('scopes identity, trust, and server.json cleanly with --home', async () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      serverId: 'srv_scoped_1',
      token: 'tok_scoped_1',
      workerUrl: 'http://127.0.0.1:9999',
    }));

    const identRes = await runFullPortForwardCli(['identity', '--home', home, '--json'], { env: {} });
    expect(identRes.exitCode).toBe(0);
    const ident = JSON.parse(identRes.stdout) as { serverId: string; identityPublicKey: string; identityFilePath: string };
    expect(ident.serverId).toBe('srv_scoped_1');
    expect(ident.identityFilePath).toBe(join(home, 'port-forward-identity.json'));

    const addRes = await runFullPortForwardCli(['trust', 'add', 'peer_1', ident.identityPublicKey, `--home=${home}`, '--json'], { env: {} });
    expect(addRes.exitCode).toBe(0);

    const listRes = await runFullPortForwardCli(['trust', 'list', '--home', home, '--json'], { env: {} });
    expect(listRes.exitCode).toBe(0);
    expect((JSON.parse(listRes.stdout) as { peers: Array<{ peerServerId: string }> }).peers.map((p) => p.peerServerId)).toEqual(['peer_1']);

    const removeRes = await runFullPortForwardCli(['trust', 'remove', 'peer_1', '--home', home, '--json'], { env: {} });
    expect(removeRes.exitCode).toBe(0);

    let capturedCred: unknown = null;
    await runFullPortForwardCli(['list', '--home', home, '--json'], {
      env: {},
      createDaemonMachineToolDeps: (overrides: DaemonMachineToolDepsOverrides) => ({
        portForwardList: async () => {
          capturedCred = await overrides.loadCredential?.();
          return { ok: true, tunnels: [] };
        },
      }),
    });
    expect(capturedCred).toEqual({
      serverUrl: 'http://127.0.0.1:9999',
      serverId: 'srv_scoped_1',
      token: 'tok_scoped_1',
    });

    let leadingCred: unknown = null;
    const leadingRes = await runFullPortForwardCli(['--home', home, 'list', '--json'], {
      env: {},
      createDaemonMachineToolDeps: (overrides: DaemonMachineToolDepsOverrides) => ({
        portForwardList: async () => {
          leadingCred = await overrides.loadCredential?.();
          return { ok: true, tunnels: [] };
        },
      }),
    });
    expect(leadingRes.exitCode).toBe(0);
    expect(leadingCred).toEqual({
      serverUrl: 'http://127.0.0.1:9999',
      serverId: 'srv_scoped_1',
      token: 'tok_scoped_1',
    });
  });

  it('fails closed inside managed session context even when --home is passed', async () => {
    const home = makeTempHome();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      serverId: 'srv_owner_bypass_attempt',
      token: 'tok_owner_bypass_attempt',
      workerUrl: 'http://127.0.0.1:1',
    }));

    const sessionEnv: NodeJS.ProcessEnv = {
      [IMCODES_SESSION_ENV]: 'deck_proj_w1',
    };

    for (const args of [
      ['open', '4668926325', '8080', '--home', home, '--json'],
      ['list', '--home', home, '--json'],
      ['close', '--all', '--home', home, '--json'],
    ]) {
      const res = await runFullPortForwardCli(args, { env: sessionEnv });
      expect(res.exitCode, `args=${JSON.stringify(args)}`).toBe(1);
      const payload = JSON.parse(res.stdout) as { ok: boolean; reason: string; error: string };
      expect(payload.ok).toBe(false);
      expect(payload.reason).toBe(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE);
      expect(payload.error).toContain('shared_machine_authority_incomplete_session_context');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('wires open/list/close and identity/trust through createProgram() without Commander rejecting flags', async () => {
    const home = makeTempHome();
    const requests: Array<{ method: string; url: string; body: string }> = [];
    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.method === 'POST') {
          res.end(JSON.stringify({ ok: true, tunnel: sampleTunnel }));
        } else if (req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, tunnels: [sampleTunnel] }));
        } else {
          res.end(JSON.stringify({ ok: true, closedCount: 1, closedTunnelIds: [sampleTunnel.tunnelId] }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    writeFileSync(join(home, 'server.json'), JSON.stringify({
      serverId: 'srv_prog_1',
      token: 'tok_prog_1',
      workerUrl: `http://127.0.0.1:${port}`,
    }));

    const outChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      outChunks.push(String(chunk));
      return true;
    });
    const sessionEnvKeys = [
      IMCODES_SESSION_ENV,
      IMCODES_DAEMON_SESSION_NAME_ENV,
      SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID,
      SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH,
      HOOK_SESSION_CREDENTIAL_ENV,
    ];
    const savedEnv = new Map<string, string | undefined>();
    for (const key of sessionEnvKeys) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    cleanups.push(() => {
      stdoutSpy.mockRestore();
      for (const [key, val] of savedEnv.entries()) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    });

    const prog = createProgram();
    await prog.parseAsync([
      'node',
      'imcodes',
      'port-forward',
      'open',
      '4668926325',
      '8080',
      '--listen-port',
      '18080',
      '--home',
      home,
      '--json',
    ]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(outChunks.join(''))).toEqual({ ok: true, tunnel: sampleTunnel });
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.url).toBe(`${PORT_FORWARD_API_PATH}?serverId=srv_prog_1`);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      targetNode: '4668926325',
      targetPort: 8080,
      listenPort: 18080,
    });

    outChunks.length = 0;
    await createProgram().parseAsync(['node', 'imcodes', 'port-forward', 'identity', '--home', home, '--json']);
    expect(process.exitCode).toBe(0);
    expect((JSON.parse(outChunks.join('')) as { serverId: string }).serverId).toBe('srv_prog_1');
  });
});
