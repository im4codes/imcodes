import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { createArtifactCatalog } from '../../server/src/services/controlled-node-artifact-catalog.js';
import { CONTROLLED_NODE_ABI_EDGE } from '../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_CAPABILITIES,
  CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS,
} from '../../shared/controlled-node-capabilities.js';
import { validateMachineExecChunkFrame, validateMachineExecResultFrame } from '../../shared/remote-exec.js';
import { buildEdgeArtifact, detectHostTargetKey, EDGE_TARGETS } from '../../scripts/build-edge-node.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function waitFor<T>(fn: () => Promise<T | null | false> | T | null | false, timeoutMs = 15_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val as T;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('imcodes-edge compiled Rust binary integration', () => {
  let workDir: string;
  let distDir: string;
  let binaryPath: string;
  let manifestPath: string;
  let pkgVersion: string;
  let targetSpec: (typeof EDGE_TARGETS)[keyof typeof EDGE_TARGETS];

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'imcodes-edge-e2e-'));
    const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    pkgVersion = pkg.version;

    const hostKey = detectHostTargetKey();
    targetSpec = EDGE_TARGETS[hostKey];
    distDir = join(REPO_ROOT, 'dist-edge');
    binaryPath = join(distDir, targetSpec.fileName);
    manifestPath = `${binaryPath}.manifest.json`;

    if (!existsSync(binaryPath) || !existsSync(manifestPath)) {
      const built = await buildEdgeArtifact({ targetKey: hostKey, outDir: distDir });
      binaryPath = built.artifactPath;
      manifestPath = built.manifestPath;
    }
  }, 180_000);

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('produces a stripped release binary with matching --version and valid edge catalog manifest', async () => {
    const out = execFileSync(binaryPath, ['--version'], { encoding: 'utf8' }).trim();
    expect(out).toBe(pkgVersion);

    const st = await stat(binaryPath);
    expect(st.size).toBeGreaterThan(200_000);
    expect(st.size).toBeLessThan(15_000_000);

    if (process.platform !== 'win32') {
      const nmOut = execFileSync('nm', ['-n', binaryPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      expect(nmOut).not.toContain('imcodes_edge::ws_client');
    }

    const catalog = createArtifactCatalog();
    const verified = await catalog.ensureVerified(
      distDir,
      targetSpec.os as 'linux' | 'mac' | 'win',
      targetSpec.arch as 'x64' | 'arm64' | 'universal',
      CONTROLLED_NODE_ABI_EDGE,
    );
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.descriptor.abiProfile).toBe('edge');
      expect(verified.descriptor.filename).toBe(targetSpec.fileName);
      expect(verified.descriptor.sha256).toBe(sha256Hex(await readFile(binaryPath)));
    }
  });

  it('redeems via --enroll-stdin and installs clean binary + service definition', async () => {
    let redeemBody: Record<string, unknown> | null = null;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/enroll/v2/redeem') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          redeemBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            abiProfile: 'edge',
            serverId: 'srv_enroll_1',
            nodeId: '1234567890',
            nodeRole: 'controlled',
            refName: 'edge-host',
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    try {
      const stateDir = join(workDir, 'enroll-state');
      const credPath = join(stateDir, 'credential.json');
      const resStdout = await new Promise<string>((resolveOut, rejectOut) => {
        const child = spawn(binaryPath, ['--enroll-stdin', '--credential', credPath, '--state-dir', stateDir], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('exit', (code) => {
          if (code === 0) resolveOut(stdout);
          else rejectOut(new Error(`enroll failed (${code}): ${stderr}`));
        });
        child.stdin.end(JSON.stringify({
          serverUrl: `http://127.0.0.1:${port}`,
          enrollToken: 'tok_edge_enroll_123',
          abiProfile: 'edge',
        }));
      });

      const enrollJson = JSON.parse(resStdout.trim());
      expect(enrollJson.ok).toBe(true);
      expect(enrollJson.serverId).toBe('srv_enroll_1');
      expect(enrollJson.nodeId).toBe('1234567890');
      expect(enrollJson.abiProfile).toBe('edge');

      expect(redeemBody).toBeTruthy();
      expect(redeemBody!.version).toBe(2);
      expect(redeemBody!.abiProfile).toBe('edge');
      expect(redeemBody!.enrollToken).toBe('tok_edge_enroll_123');
      expect(String(redeemBody!.nodeTokenHash)).toMatch(/^[a-f0-9]{64}$/);

      const savedCred = JSON.parse(await readFile(credPath, 'utf8'));
      expect(savedCred.abiProfile).toBe('edge');
      expect(savedCred.serverId).toBe('srv_enroll_1');
      expect(savedCred.nodeId).toBe('1234567890');
      expect(sha256Hex(savedCred.token)).toBe(redeemBody!.nodeTokenHash);

      const pubId = JSON.parse(await readFile(join(stateDir, 'public-identity.json'), 'utf8'));
      expect(pubId).toEqual({
        version: 1,
        nodeId: '1234567890',
        serverUrl: `http://127.0.0.1:${port}`,
      });

      const binDest = join(stateDir, 'bin', targetSpec.fileName);
      const svcDir = join(stateDir, 'svc');
      const installOut = execFileSync(binaryPath, [
        'install',
        '--no-os-register',
        '--credential', credPath,
        '--state-dir', stateDir,
        '--bin-dest', binDest,
        '--service-dir', svcDir,
      ], { encoding: 'utf8' });
      const installJson = JSON.parse(installOut.trim());
      expect(installJson.ok).toBe(true);
      expect(existsSync(installJson.servicePath)).toBe(true);
      expect(execFileSync(binDest, ['--version'], { encoding: 'utf8' }).trim()).toBe(pkgVersion);
    } finally {
      server.close();
    }
  });

  it('runs live WSS auth, heartbeat_ack, MACHINE_EXEC, file transfer, and permanent close 4003', async () => {
    const serverId = 'srv_ws_edge_1';
    const token = 'edge_ws_tok_abcdef123456';
    const stateDir = join(workDir, 'ws-state');
    const credPath = join(stateDir, 'credential.json');
    const sampleDir = join(workDir, 'sample-files');
    await mkdir(stateDir, { recursive: true });
    await mkdir(sampleDir, { recursive: true });
    const sampleFile = join(sampleDir, 'hello.txt');
    await writeFile(sampleFile, 'hello-from-edge-file');

    const inboundMessages: Record<string, unknown>[] = [];
    let connectedWs: WebSocket | null = null;

    const httpServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/relay/upload-src') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('uploaded-via-relay-edge');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (ws, req) => {
      if (req.url !== `/api/server/${serverId}/ws`) {
        ws.close(1008);
        return;
      }
      connectedWs = ws;
      ws.on('message', (data) => {
        inboundMessages.push(JSON.parse(data.toString('utf8')));
      });
    });

    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = (httpServer.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${port}`;

    await writeFile(credPath, JSON.stringify({
      version: 2,
      serverId,
      serverUrl,
      token,
      installId: 'inst-ws-1',
      abiProfile: 'edge',
      nodeRole: 'controlled',
    }));

    const child = spawn(binaryPath, ['--headless', '--credential', credPath, '--state-dir', stateDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      // 1. Auth frame
      const auth = await waitFor(
        () => inboundMessages.find((m) => m.type === 'auth'),
        10_000,
        'auth frame',
      );
      expect(auth.serverId).toBe(serverId);
      expect(auth.token).toBe(token);
      expect(auth.daemonVersion).toBe(pkgVersion);
      expect(auth.abiProfile).toBe('edge');
      const caps = auth.capabilities as string[];
      expect(caps.length).toBeLessThanOrEqual(CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS);
      for (const cap of caps) {
        expect(CONTROLLED_NODE_CAPABILITIES).toContain(cap);
      }

      // 2. Send heartbeat_ack -> adopts nodeId, updates leases & endpoints
      connectedWs!.send(JSON.stringify({
        type: 'heartbeat_ack',
        serverId,
        abiProfile: 'edge',
        nodeId: '9876543210',
        serverUrls: [serverUrl],
        serverTime: Date.now(),
        sentAt: Date.now(),
      }));

      await waitFor(
        async () => existsSync(join(stateDir, 'health-lease.json'))
          && existsSync(join(stateDir, 'liveness-lease.json'))
          && existsSync(join(stateDir, 'public-identity.json'))
          && existsSync(join(stateDir, 'server-endpoints.json')),
        10_000,
        'leases & identity persisted',
      );
      const pubId = JSON.parse(await readFile(join(stateDir, 'public-identity.json'), 'utf8'));
      expect(pubId.nodeId).toBe('9876543210');

      // 3. MACHINE_EXEC success streaming + timeout kill
      const execShell = process.platform === 'win32' ? 'cmd' : 'sh';
      const execCmd = process.platform === 'win32' ? 'echo edge-exec-ok' : 'printf "edge-exec-ok\\n"';
      connectedWs!.send(JSON.stringify({
        type: 'machine.exec',
        correlationId: 'exec-live-1',
        shell: execShell,
        command: execCmd,
        timeoutMs: 5000,
      }));
      const execRes = await waitFor(
        () => inboundMessages.find((m) => m.type === 'machine.exec_result' && m.correlationId === 'exec-live-1'),
        10_000,
        'machine.exec_result',
      );
      expect(validateMachineExecResultFrame(execRes).ok).toBe(true);
      expect(execRes.ok).toBe(true);
      expect(execRes.exitCode).toBe(0);
      expect(String(execRes.stdout)).toContain('edge-exec-ok');

      const chunks = inboundMessages.filter(
        (m) => m.type === 'machine.exec_chunk' && m.correlationId === 'exec-live-1',
      );
      expect(chunks.length).toBeGreaterThan(0);
      for (const ch of chunks) {
        expect(validateMachineExecChunkFrame(ch).ok).toBe(true);
      }

      const timeoutCmd = process.platform === 'win32' ? 'ping -n 10 127.0.0.1 >nul' : 'sleep 10';
      connectedWs!.send(JSON.stringify({
        type: 'machine.exec',
        correlationId: 'exec-live-timeout',
        shell: execShell,
        command: timeoutCmd,
        timeoutMs: 1000,
      }));
      const timeoutRes = await waitFor(
        () => inboundMessages.find((m) => m.type === 'machine.exec_result' && m.correlationId === 'exec-live-timeout'),
        10_000,
        'machine.exec_result timeout',
      );
      expect(validateMachineExecResultFrame(timeoutRes).ok).toBe(true);
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.timedOut).toBe(true);
      expect(timeoutRes.error).toBe('timeout');

      // 4. File transfer directory_list, path_handle, download, upload_fetch, delete_attachment
      connectedWs!.send(JSON.stringify({
        type: 'file.directory_list',
        requestId: 'dl-dir-1',
        path: sampleDir,
      }));
      const dirDone = await waitFor(
        () => inboundMessages.find((m) => m.type === 'file.directory_list_done' && m.requestId === 'dl-dir-1'),
        10_000,
        'directory_list_done',
      );
      expect((dirDone.entries as Array<{ name: string }>).some((e) => e.name === 'hello.txt')).toBe(true);

      connectedWs!.send(JSON.stringify({
        type: 'file.path_handle',
        requestId: 'ph-1',
        path: sampleFile,
      }));
      const phDone = await waitFor(
        () => inboundMessages.find((m) => m.type === 'file.path_handle_done' && m.requestId === 'ph-1'),
        10_000,
        'path_handle_done',
      );
      const localAttId = (phDone.attachment as { id: string }).id;

      connectedWs!.send(JSON.stringify({
        type: 'file.download',
        downloadId: 'down-1',
        attachmentId: localAttId,
      }));
      const dlDone = await waitFor(
        () => inboundMessages.find((m) => m.type === 'file.download_done' && m.downloadId === 'down-1'),
        10_000,
        'download_done',
      );
      expect(Buffer.from(String(dlDone.content), 'base64').toString('utf8')).toBe('hello-from-edge-file');

      connectedWs!.send(JSON.stringify({
        type: 'file.upload_fetch',
        uploadId: 'up-1',
        filename: 'relay.txt',
        originalName: 'relay.txt',
        size: 22,
        downloadUrl: `${serverUrl}/relay/upload-src`,
      }));
      const upDone = await waitFor(
        () => inboundMessages.find((m) => m.type === 'file.upload_done' && m.uploadId === 'up-1'),
        10_000,
        'upload_done',
      );
      const upAtt = upDone.attachment as { id: string; daemonPath: string };
      expect(await readFile(upAtt.daemonPath, 'utf8')).toBe('uploaded-via-relay-edge');

      connectedWs!.send(JSON.stringify({
        type: 'file.delete_attachment',
        requestId: 'del-1',
        attachmentId: upAtt.id,
      }));
      await waitFor(
        () => inboundMessages.find((m) => m.type === 'file.delete_attachment_done' && m.requestId === 'del-1'),
        10_000,
        'file.delete_attachment_done',
      );
      expect(existsSync(upAtt.daemonPath)).toBe(false);

      // 5. Permanent close 4003 stops reconnect loop cleanly with exit code 3
      const exitPromise = new Promise<number | null>((resolveExit) => {
        child.once('exit', (code) => resolveExit(code));
      });
      connectedWs!.close(4003, 'revoked');
      const exitCode = await exitPromise;
      expect(exitCode).toBe(3);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      wss.close();
      httpServer.close();
    }
  });

  it('performs DAEMON_UPGRADE download, manifest verification, atomic swap, and relaunch', async () => {
    const serverId = 'srv_ws_upgrade';
    const token = 'edge_upg_tok_123456';
    const stateDir = join(workDir, 'upg-state');
    const binDir = join(workDir, 'upg-bin');
    await mkdir(stateDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const stagedExeCopy = join(binDir, targetSpec.fileName);
    await copyFile(binaryPath, stagedExeCopy);
    const credPath = join(stateDir, 'credential.json');

    const binaryBytes = await readFile(binaryPath);
    const manifestJson = await readFile(manifestPath, 'utf8');

    let wsCount = 0;
    let upgradeHeadersOk = false;
    const msgs: Record<string, unknown>[] = [];
    let firstWs: WebSocket | null = null;
    let secondWsSeen = false;

    const httpServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/enroll/v2/node-artifact')) {
        const authHdr = req.headers.authorization;
        const srvHdr = req.headers['x-server-id'];
        if (authHdr === `Bearer ${token}` && srvHdr === serverId) {
          upgradeHeadersOk = true;
        }
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.searchParams.get('asset') === 'node-manifest') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(manifestJson);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(binaryBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (ws) => {
      wsCount += 1;
      if (wsCount === 1) firstWs = ws;
      else secondWsSeen = true;
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString('utf8'));
        msgs.push(m);
        if (m.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'heartbeat_ack',
            serverId,
            abiProfile: 'edge',
            nodeId: '2234567890',
          }));
        }
      });
    });

    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = (httpServer.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${port}`;

    await writeFile(credPath, JSON.stringify({
      version: 2,
      serverId,
      serverUrl,
      token,
      installId: 'inst-upg-1',
      abiProfile: 'edge',
      nodeRole: 'controlled',
    }));

    const child: ChildProcess = spawn(
      stagedExeCopy,
      ['--headless', '--credential', credPath, '--state-dir', stateDir],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let childExitResolve!: (c: number | null) => void;
    const firstExit = new Promise<number | null>((r) => { childExitResolve = r; });
    child.once('exit', (c) => childExitResolve(c));

    try {
      await waitFor(() => firstWs && msgs.some((m) => m.type === 'auth'), 10_000, 'initial auth');
      firstWs!.send(JSON.stringify({
        type: 'daemon.upgrade',
        targetVersion: pkgVersion,
      }));

      await waitFor(
        () => msgs.some((m) => m.type === 'daemon.upgrading'),
        15_000,
        'daemon.upgrading',
      );
      expect(upgradeHeadersOk).toBe(true);

      await waitFor(() => secondWsSeen, 15_000, 'relaunched upgraded node WSS reconnect');
      await firstExit;

      const resultRec = JSON.parse(await readFile(join(stateDir, 'last-upgrade-result.json'), 'utf8'));
      expect(resultRec.ok).toBe(true);
      expect(resultRec.rolledBack).toBe(false);
      expect(existsSync(`${stagedExeCopy}.upgrade-old`)).toBe(true);
    } finally {
      // Terminate relaunched child if still connected
      for (const client of wss.clients) {
        client.close(4003, 'test_cleanup');
      }
      if (child.exitCode === null) child.kill('SIGKILL');
      wss.close();
      httpServer.close();
    }
  });
});
