import { createHash } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  PORT_FORWARD_ERRORS,
  PORT_FORWARD_MSG,
  PORT_FORWARD_TRANSPORT,
  PORT_FORWARD_TRANSPORT_PREF,
  type PortForwardWireMessage,
} from '../../shared/port-forward.js';
import { generateEndpointIdentityKeyPair } from '../../src/daemon/port-forward-crypto.js';
import { PORT_FORWARD_STRICT_TRUST_ENV, PortForwardEngine } from '../../src/daemon/port-forward-engine.js';
import { PortForwardRouter, type PortForwardBridgeEndpoint } from '../../server/src/ws/port-forward-router.js';
import { buildEdgeArtifact, detectHostTargetKey, EDGE_TARGETS } from '../../scripts/build-edge-node.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const cleanupCallbacks: Array<() => Promise<void> | void> = [];
let cachedEdgeBin: string | null = null;

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

async function ensureEdgeBinaryPath(): Promise<string> {
  if (cachedEdgeBin && existsSync(cachedEdgeBin)) {
    return cachedEdgeBin;
  }
  const hostKey = detectHostTargetKey();
  const targetSpec = EDGE_TARGETS[hostKey];
  const exeExt = process.platform === 'win32' ? '.exe' : '';
  const candidates = [
    resolve(REPO_ROOT, 'dist-edge', targetSpec.fileName),
    resolve(REPO_ROOT, 'target/release', `imcodes-edge${exeExt}`),
    resolve(REPO_ROOT, 'crates/imcodes-edge/target/release', `imcodes-edge${exeExt}`),
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      cachedEdgeBin = c;
      return c;
    }
  }
  const built = await buildEdgeArtifact({
    targetKey: hostKey,
    outDir: join(REPO_ROOT, 'dist-edge'),
    smoke:
      (hostKey === 'win-x64' && !process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT)
      || (hostKey === 'macos' && !process.env.IMCODES_MACOS_SIGNING_IDENTITY),
  });
  cachedEdgeBin = built.artifactPath;
  return built.artifactPath;
}

async function startInteropAppServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const bigPayload = Buffer.allocUnsafe(768 * 1024);
  for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 19 + 7) & 0xff;
  const bigHash = createHash('sha256').update(bigPayload).digest('hex');

  const httpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/hello') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, engine: 'ts-rust-interop' }));
      return;
    }
    if (req.url === '/large') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-sha256': bigHash,
      });
      res.end(bigPayload);
      return;
    }
    if (req.url === '/echo' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.concat(chunks));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      ws.send(isBinary ? data : `echo:${data.toString()}`);
    });
  });

  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    close: () =>
      new Promise<void>((resolveClose) => {
        wss.close(() => httpServer.close(() => resolveClose()));
      }),
  };
}

function httpGet(
  port: number,
  path: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolveReq({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

async function runInteropTrafficSuite(listenPort: number): Promise<void> {
  const hello = await httpGet(listenPort, '/hello');
  expect(hello.status).toBe(200);
  expect(JSON.parse(hello.body.toString('utf8'))).toEqual({ ok: true, engine: 'ts-rust-interop' });

  await new Promise<void>((resolveWs, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${listenPort}/ws`);
    ws.once('error', reject);
    ws.once('open', () => ws.send('hello-rust-ts'));
    ws.once('message', (data) => {
      expect(data.toString()).toBe('echo:hello-rust-ts');
      ws.close();
      resolveWs();
    });
  });

  const parallel = await Promise.all(
    Array.from({ length: 4 }, () => httpGet(listenPort, '/large')),
  );
  for (const res of parallel) {
    expect(res.status).toBe(200);
    const actualHash = createHash('sha256').update(res.body).digest('hex');
    expect(actualHash).toBe(res.headers['x-sha256']);
  }
}

async function createTsRustHybridRig(options?: {
  strictTrust?: boolean;
  tsDisableDirectTcp?: boolean;
  tsDisableDirectUdp?: boolean;
}) {
  const binPath = await ensureEdgeBinaryPath();
  const stateDir = mkdtempSync(join(tmpdir(), 'imcodes-pf-edge-interop-'));
  const credPath = join(stateDir, 'credential.json');
  const tsIdentity = generateEndpointIdentityKeyPair();

  const idOut = execFileSync(
    binPath,
    ['port-forward', 'identity', '--state-dir', stateDir, '--json'],
    { encoding: 'utf8' },
  );
  const rustIdentity = JSON.parse(idOut) as { publicKeyB64: string; fingerprint: string };
  expect(rustIdentity.publicKeyB64).toBeTruthy();
  expect(rustIdentity.fingerprint).toBeTruthy();

  if (!options?.strictTrust) {
    execFileSync(
      binPath,
      ['port-forward', 'trust', 'add', 'node_ts', tsIdentity.publicKeyB64, '--state-dir', stateDir, '--json'],
      { encoding: 'utf8' },
    );
    const listOut = execFileSync(
      binPath,
      ['port-forward', 'trust', 'list', '--state-dir', stateDir, '--json'],
      { encoding: 'utf8' },
    );
    const parsedList = JSON.parse(listOut) as { peers: Array<{ serverId: string; publicKeyB64: string }> };
    expect(
      parsedList.peers.some((p) => p.serverId === 'node_ts' && p.publicKeyB64 === tsIdentity.publicKeyB64),
    ).toBe(true);
  }

  let rustWs: WebSocket | null = null;
  let rustAuthResolved = false;
  let resolveRustReady!: () => void;
  const rustReadyPromise = new Promise<void>((r) => {
    resolveRustReady = r;
  });

  const bridges = new Map<string, PortForwardBridgeEndpoint>();
  const router = new PortForwardRouter({
    lookupBridge: (id) => bridges.get(id),
    getIceServers: () => [],
    prepareTimeoutMs: 5_000,
    establishTimeoutMs: 8_000,
  });

  const wsServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wsServer.once('listening', () => r()));
  const wsPort = (wsServer.address() as { port: number }).port;
  const wireLog: string[] = [];

  wsServer.on('connection', (ws, req) => {
    if (!req.url?.includes('/api/server/node_rust/ws')) {
      ws.close();
      return;
    }
    rustWs = ws;
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'auth') {
        ws.send(
          JSON.stringify({
            type: 'heartbeat_ack',
            abiProfile: 'edge',
            serverId: 'node_rust',
            nodeId: '9876543210',
          }),
        );
        if (!rustAuthResolved) {
          rustAuthResolved = true;
          resolveRustReady();
        }
        return;
      }
      if (msg.type === 'heartbeat') {
        ws.send(
          JSON.stringify({
            type: 'heartbeat_ack',
            abiProfile: 'edge',
            serverId: 'node_rust',
            nodeId: '9876543210',
          }),
        );
        return;
      }
      if (typeof msg.type === 'string' && msg.type.startsWith('port_forward.')) {
        if (msg.type !== PORT_FORWARD_MSG.RELAY_FRAME && msg.type !== PORT_FORWARD_MSG.STATS) {
          wireLog.push(`rust->router:${msg.type}:${JSON.stringify(msg)}`);
        }
        router.handleDaemonMessage('node_rust', 1, msg as PortForwardWireMessage);
      }
    });
  });

  writeFileSync(
    credPath,
    JSON.stringify({
      version: 2,
      serverId: 'node_rust',
      serverUrl: `http://127.0.0.1:${wsPort}`,
      nodeId: '9876543210',
      token: 'interop-test-token',
      installId: 'interop-inst',
      abiProfile: 'edge',
      nodeRole: 'controlled',
    }),
  );

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    IMCODES_PORT_FORWARD_INTERFACE_ADDRS: '127.0.0.1',
  };
  if (options?.strictTrust) {
    childEnv[PORT_FORWARD_STRICT_TRUST_ENV] = '1';
  }

  const rustProc: ChildProcess = spawn(
    binPath,
    ['--headless', '--state-dir', stateDir, '--credential', credPath],
    {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let rustStderr = '';
  rustProc.stderr?.on('data', (d) => {
    rustStderr += d.toString('utf8');
  });

  const tsEngine = new PortForwardEngine({
    sendWs: (msg) => {
      if (msg.type !== PORT_FORWARD_MSG.RELAY_FRAME && msg.type !== PORT_FORWARD_MSG.STATS) {
        wireLog.push(`ts->router:${msg.type}:${JSON.stringify(msg)}`);
      }
      queueMicrotask(() => {
        router.handleDaemonMessage('node_ts', 1, msg);
      });
    },
    collectInterfaceAddresses: () => ['127.0.0.1'],
    identityKeyPair: tsIdentity,
    resolveTrustedPeerPublicKey: (id) => (id === 'node_rust' ? rustIdentity.publicKeyB64 : null),
    disableDirectTcp: options?.tsDisableDirectTcp,
    disableDirectUdp: options?.tsDisableDirectUdp,
    timeouts: {
      directTcpMs: 1_200,
      directTcpPreferenceWaitMs: 100,
      directTcpTargetDialDelayMs: 40,
      udpPunchMs: 2_000,
      udpPunchIntervalMs: 60,
      stunProbeMs: 100,
    },
  });

  bridges.set('node_ts', {
    isDaemonConnected: () => true,
    daemonConnectionGeneration: () => 1,
    trySendPortForward: (message) => {
      void tsEngine.handleMessage(message);
      return true;
    },
  });

  bridges.set('node_rust', {
    isDaemonConnected: () => rustWs !== null && rustWs.readyState === WebSocket.OPEN,
    daemonConnectionGeneration: () => 1,
    trySendPortForward: (message) => {
      if (!rustWs || rustWs.readyState !== WebSocket.OPEN) return false;
      rustWs.send(JSON.stringify(message));
      return true;
    },
  });

  cleanupCallbacks.push(async () => {
    tsEngine.closeAll('test_cleanup');
    if (!rustProc.killed) {
      rustProc.kill('SIGTERM');
      await new Promise<void>((r) => {
        const t = setTimeout(r, 1_000);
        rustProc.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
    await new Promise<void>((r) => wsServer.close(() => r()));
    rmSync(stateDir, { recursive: true, force: true });
  });

  await Promise.race([
    rustReadyPromise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`imcodes-edge did not authenticate in time. stderr=${rustStderr}`)),
        8_000,
      ),
    ),
  ]);

  return { router, tsEngine, binPath, stateDir, tsIdentity, rustIdentity, wireLog, getStderr: () => rustStderr };
}

describe('TS PortForwardEngine <-> Rust imcodes-edge cross-language interop', () => {
  beforeAll(async () => {
    await ensureEdgeBinaryPath();
  }, 180_000);

  it('completes E2EE handshake, bidirectional mux traffic, and teardown over RELAY', async () => {
    const app = await startInteropAppServer();
    cleanupCallbacks.push(() => app.close());

    const { router, wireLog, getStderr } = await createTsRustHybridRig();

    const res = await router.openTunnel({
      userId: 'u_interop',
      listenNode: 'node_ts',
      listenServerId: 'node_ts',
      listenPort: 0,
      targetNode: 'node_rust',
      targetServerId: 'node_rust',
      targetHost: '127.0.0.1',
      targetPort: app.port,
      ttlSeconds: 120,
      transport: PORT_FORWARD_TRANSPORT_PREF.RELAY,
    });
    expect(res, `${JSON.stringify(res)}\nWIRE:\n${wireLog.join('\n')}\nSTDERR:\n${getStderr()}`).toMatchObject({ ok: true });
    if (!res.ok) return;

    expect(res.tunnel.transportMode).toBe(PORT_FORWARD_TRANSPORT.RELAY);
    expect(res.tunnel.listenPort).toBeGreaterThan(0);

    try {
      await runInteropTrafficSuite(res.tunnel.listenPort!);
    } catch (err) {
      throw new Error(`${String(err)}\nWIRE:\n${wireLog.join('\n')}\nSTDERR:\n${getStderr()}`);
    }

    const closed = await router.closeTunnelForUser('u_interop', res.tunnel.tunnelId, 'test_done');
    expect(closed.ok).toBe(true);
  }, 20_000);

  it('completes E2EE handshake, bidirectional mux traffic, and teardown over DIRECT_TCP (AUTO)', async () => {
    const app = await startInteropAppServer();
    cleanupCallbacks.push(() => app.close());

    const { router, wireLog, getStderr } = await createTsRustHybridRig();

    const res = await router.openTunnel({
      userId: 'u_interop',
      listenNode: 'node_ts',
      listenServerId: 'node_ts',
      listenPort: 0,
      targetNode: 'node_rust',
      targetServerId: 'node_rust',
      targetHost: '127.0.0.1',
      targetPort: app.port,
      ttlSeconds: 120,
      transport: PORT_FORWARD_TRANSPORT_PREF.AUTO,
    });
    expect(res, `${JSON.stringify(res)}\nWIRE:\n${wireLog.join('\n')}\nSTDERR:\n${getStderr()}`).toMatchObject({ ok: true });
    if (!res.ok) return;

    expect(res.tunnel.transportMode).toBe(PORT_FORWARD_TRANSPORT.DIRECT_TCP);
    expect(res.tunnel.listenPort).toBeGreaterThan(0);

    try {
      await runInteropTrafficSuite(res.tunnel.listenPort!);
    } catch (err) {
      throw new Error(`${String(err)}\nWIRE:\n${wireLog.join('\n')}\nSTDERR:\n${getStderr()}`);
    }

    const closed = await router.closeTunnelForUser('u_interop', res.tunnel.tunnelId, 'test_done');
    expect(closed.ok).toBe(true);
  }, 20_000);

  it('completes Rust-listen <-> TS-target over DIRECT_UDP_P2P (ARQ)', async () => {
    const app = await startInteropAppServer();
    cleanupCallbacks.push(() => app.close());

    const { router, wireLog, getStderr } = await createTsRustHybridRig({ tsDisableDirectTcp: true });

    const res = await router.openTunnel({
      userId: 'u_interop',
      listenNode: 'node_rust',
      listenServerId: 'node_rust',
      listenPort: 0,
      targetNode: 'node_ts',
      targetServerId: 'node_ts',
      targetHost: '127.0.0.1',
      targetPort: app.port,
      ttlSeconds: 120,
      transport: PORT_FORWARD_TRANSPORT_PREF.P2P_ONLY,
    });
    expect(res, `${JSON.stringify(res)}\nWIRE:\n${wireLog.join('\n')}\nSTDERR:\n${getStderr()}`).toMatchObject({ ok: true });
    if (!res.ok) return;

    expect(res.tunnel.transportMode).toBe(PORT_FORWARD_TRANSPORT.DIRECT_UDP_P2P);
    expect(res.tunnel.listenPort).toBeGreaterThan(0);

    try {
      await runInteropTrafficSuite(res.tunnel.listenPort!);
    } catch (err) {
      throw new Error(`${String(err)}\nWIRE:\n${wireLog.join('\n')}\nSTDERR:\n${getStderr()}`);
    }

    const closed = await router.closeTunnelForUser('u_interop', res.tunnel.tunnelId, 'test_done');
    expect(closed.ok).toBe(true);
  }, 20_000);

  it('fails closed with scoped_auth when Rust edge strict trust rejects unpinned TS peer', async () => {
    const app = await startInteropAppServer();
    cleanupCallbacks.push(() => app.close());

    const { router } = await createTsRustHybridRig({ strictTrust: true });

    const res = await router.openTunnel({
      userId: 'u_interop',
      listenNode: 'node_ts',
      listenServerId: 'node_ts',
      listenPort: 0,
      targetNode: 'node_rust',
      targetServerId: 'node_rust',
      targetHost: '127.0.0.1',
      targetPort: app.port,
      ttlSeconds: 120,
      transport: PORT_FORWARD_TRANSPORT_PREF.RELAY,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe(PORT_FORWARD_ERRORS.SCOPED_AUTH);
    }
  }, 15_000);
});
