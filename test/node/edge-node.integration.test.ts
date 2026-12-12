import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { createEnrollRoutes } from '../../server/src/routes/enroll.js';
import { createArtifactCatalog } from '../../server/src/services/controlled-node-artifact-catalog.js';
import { CONTROLLED_NODE_ABI_EDGE } from '../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_CAPABILITIES,
  CONTROLLED_NODE_ADVERTISED_MAX_ITEMS_FOR_OLDER_SERVERS,
} from '../../shared/controlled-node-capabilities.js';
import { validateMachineExecChunkFrame, validateMachineExecResultFrame } from '../../shared/remote-exec.js';
import { buildEdgeArtifact, detectHostTargetKey, EDGE_TARGETS } from '../../scripts/build-edge-node.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const execFileAsync = promisify(execFile);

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
    const smoke =
      (hostKey === 'win-x64' && !process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT)
      || (hostKey === 'macos' && !process.env.IMCODES_MACOS_SIGNING_IDENTITY);
    distDir = join(REPO_ROOT, 'dist-edge');
    binaryPath = join(distDir, targetSpec.fileName);
    const realManifestPath = `${binaryPath}.manifest.json`;
    const smokeMetaPath = `${binaryPath}.smoke.json`;

    if (existsSync(binaryPath) && existsSync(realManifestPath)) {
      manifestPath = realManifestPath;
    } else if (smoke && existsSync(binaryPath) && existsSync(smokeMetaPath)) {
      manifestPath = smokeMetaPath;
    } else {
      const built = await buildEdgeArtifact({ targetKey: hostKey, outDir: distDir, smoke });
      binaryPath = built.artifactPath;
      manifestPath = built.manifestPath;
    }
  }, 180_000);

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('produces a stripped binary matching --version, true Universal 2 macOS slices, and enforces release signing gates', async () => {
    const out = execFileSync(binaryPath, ['--version'], { encoding: 'utf8' }).trim();
    expect(out).toBe(pkgVersion);

    const st = await stat(binaryPath);
    expect(st.size).toBeGreaterThan(200_000);
    expect(st.size).toBeLessThan(15_000_000);

    if (process.platform === 'darwin') {
      const archs = execFileSync('lipo', ['-archs', binaryPath], { encoding: 'utf8' }).trim().split(/\s+/);
      expect(archs).toContain('arm64');
      expect(archs).toContain('x86_64');
    }

    if (process.platform !== 'win32') {
      const nmOut = execFileSync('nm', ['-n', binaryPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      expect(nmOut).not.toContain('imcodes_edge::ws_client');
    }

    if (manifestPath.endsWith('.manifest.json')) {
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
    }

    // Fail-closed release gate checks
    await expect(
      buildEdgeArtifact({
        targetKey: 'win-x64',
        outDir: join(workDir, 'unsigned-win'),
        smoke: false,
        authenticodeSignerSha256: undefined,
        windowsCertThumbprint: undefined,
      }),
    ).rejects.toThrow(/IMCODES_WINDOWS_SIGNING_CERT/);

    await expect(
      buildEdgeArtifact({
        targetKey: 'macos',
        outDir: join(workDir, 'unsigned-macos'),
        smoke: false,
        macosSigningIdentity: undefined,
      }),
    ).rejects.toThrow(/IMCODES_MACOS_SIGNING_IDENTITY/);

    await expect(
      buildEdgeArtifact({
        targetKey: 'macos',
        outDir: join(workDir, 'bad-macos-identity'),
        smoke: false,
        macosSigningIdentity: 'Developer ID Application: Example',
      }),
    ).rejects.toThrow(/40-hex IMCODES_MACOS_SIGNING_IDENTITY/);
    await expect(
      buildEdgeArtifact({
        targetKey: detectHostTargetKey(),
        outDir: join(workDir, 'bad-ver'),
        version: 'not valid!',
      }),
    ).rejects.toThrow(/Invalid build version/);

    // Smoke build separates .smoke.json from release .manifest.json
    const smokeOutDir = join(workDir, 'smoke-only');
    const smokeRes = await buildEdgeArtifact({
      targetKey: detectHostTargetKey(),
      outDir: smokeOutDir,
      smoke: true,
    });
    expect(smokeRes.manifestPath.endsWith('.smoke.json')).toBe(true);
    expect(existsSync(join(smokeOutDir, `${targetSpec.fileName}.manifest.json`))).toBe(false);
  }, 180_000);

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
      const { stdout: installOut } = await execFileAsync(binaryPath, [
        'install',
        '--no-os-register',
        '--credential', credPath,
        '--state-dir', stateDir,
        '--bin-dest', binDest,
        '--service-dir', svcDir,
      ], { encoding: 'utf8' });
      const installJson = JSON.parse(installOut.trim());
      expect(installJson.ok).toBe(true);
      expect(installJson.remoteDesktopInstalled).toBe(false);
      expect(existsSync(installJson.servicePath)).toBe(true);
      if (process.platform === 'linux') {
        expect(installJson.servicePath).toBe(join(svcDir, 'edge-ctl.service'));
        const unitText = await readFile(installJson.servicePath, 'utf8');
        expect(unitText).toContain('Description=IM.codes Agent');
        expect(unitText).toContain('MemoryAccounting=yes');
        expect(unitText).not.toContain('MemoryHigh=');
        expect(unitText).toContain('MemoryMax=2G');
        expect(unitText).toContain('TasksMax=2048');
        expect(unitText).toContain('OOMPolicy=continue');
        expect(unitText).toContain('KillMode=process');
      }
      expect(execFileSync(binDest, ['--version'], { encoding: 'utf8' }).trim()).toBe(pkgVersion);
    } finally {
      server.close();
    }
  });

  it('enforces pre-auth privilege denial, runs WSS auth/heartbeat/MACHINE_EXEC/file transfer, and handles 4003', async () => {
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
      if (req.method === 'GET' && req.url === '/relay/slow-upload') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '200' });
        res.write('partial-chunk');
        const t = setTimeout(() => {
          if (!res.destroyed) res.end();
        }, 5000);
        res.on('close', () => clearTimeout(t));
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

    let stderrLog = '';
    const child = spawn(binaryPath, ['--headless', '--credential', credPath, '--state-dir', stateDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (d) => { stderrLog += d.toString(); });

    try {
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
      if (process.platform === 'win32') {
        expect(caps.some((c) => c.startsWith('file.transfer.'))).toBe(false);
        expect(caps).toContain('controlled-node.safe-self-upgrade.v2');
      } else {
        expect(caps).toContain('file.transfer.directory.v1');
        expect(caps).toContain('file.transfer.upload_fetch.v1');
        expect(caps).toContain('controlled-node.safe-self-upgrade.v2');
      }

      // Pre-auth privileged messages sent BEFORE valid heartbeat_ack must produce ZERO responses
      connectedWs!.send(JSON.stringify({
        type: 'machine.exec',
        correlationId: 'preauth-denied-exec',
        shell: process.platform === 'win32' ? 'cmd' : 'sh',
        command: 'echo should_never_run',
      }));
      connectedWs!.send(JSON.stringify({
        type: 'file.directory_list',
        requestId: 'preauth-denied-dir',
        path: sampleDir,
      }));
      // Pre-auth node_context notifications must succeed cleanly without rejection warnings
      connectedWs!.send(JSON.stringify({
        type: 'remote_desktop.node_context.current',
        hostId: 'host_preauth_1',
        daemonGeneration: 1,
      }));
      connectedWs!.send(JSON.stringify({
        type: 'remote_desktop.node_context.unavailable',
        daemonGeneration: 1,
      }));
      await new Promise((r) => setTimeout(r, 150));
      expect(inboundMessages.some((m) => m.correlationId === 'preauth-denied-exec')).toBe(false);
      expect(inboundMessages.some((m) => m.requestId === 'preauth-denied-dir')).toBe(false);
      expect(inboundMessages.some((m) => m.type === 'remote_desktop.terminal')).toBe(false);
      expect(stderrLog).not.toContain('remote_desktop.node_context.');

      // Send complete authenticated heartbeat_ack -> adopts nodeId, unlocks session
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

      // Post-auth node_context notifications must be accepted without protocol_error/worker_failed
      connectedWs!.send(JSON.stringify({
        type: 'remote_desktop.node_context.current',
        hostId: 'host_postauth_1',
        daemonGeneration: 2,
      }));
      connectedWs!.send(JSON.stringify({
        type: 'remote_desktop.node_context.unavailable',
        daemonGeneration: 2,
      }));
      await new Promise((r) => setTimeout(r, 100));
      expect(inboundMessages.some((m) => m.type === 'remote_desktop.terminal')).toBe(false);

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

      const nonZeroCmd = process.platform === 'win32'
        ? 'echo edge-nonzero-out & echo edge-nonzero-err 1>&2 & exit /b 42'
        : 'printf "edge-nonzero-out\\n"; printf "edge-nonzero-err\\n" >&2; exit 42';
      connectedWs!.send(JSON.stringify({
        type: 'machine.exec',
        correlationId: 'exec-live-nonzero',
        shell: execShell,
        command: nonZeroCmd,
        timeoutMs: 5000,
      }));
      const nonZeroRes = await waitFor(
        () => inboundMessages.find((m) => m.type === 'machine.exec_result' && m.correlationId === 'exec-live-nonzero'),
        10_000,
        'machine.exec_result nonzero',
      );
      expect(validateMachineExecResultFrame(nonZeroRes)).toEqual({
        ok: true,
        value: expect.objectContaining({
          correlationId: 'exec-live-nonzero',
          ok: true,
          exitCode: 42,
          timedOut: false,
        }),
      });
      expect(nonZeroRes.error).toBeUndefined();
      expect(String(nonZeroRes.stdout)).toContain('edge-nonzero-out');
      expect(String(nonZeroRes.stderr)).toContain('edge-nonzero-err');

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

      if (process.platform === 'win32') {
        connectedWs!.send(JSON.stringify({
          type: 'file.directory_list',
          requestId: 'win-deny-dir',
          path: sampleDir,
        }));
        const dirDeny = await waitFor(
          () => inboundMessages.find((m) => m.type === 'file.directory_list_error' && m.requestId === 'win-deny-dir'),
          10_000,
          'windows directory_list fail-closed error',
        );
        expect(dirDeny.error).toBe('unsupported_platform');

        connectedWs!.send(JSON.stringify({
          type: 'file.path_handle',
          requestId: 'win-deny-ph',
          path: sampleFile,
        }));
        const phDeny = await waitFor(
          () => inboundMessages.find((m) => m.type === 'file.path_handle_error' && m.requestId === 'win-deny-ph'),
          10_000,
          'windows path_handle fail-closed error',
        );
        expect(phDeny.error).toBe('unsupported_platform');

        connectedWs!.send(JSON.stringify({
          type: 'file.upload_fetch',
          uploadId: 'win-deny-up',
          filename: 'win-deny.txt',
          originalName: 'win-deny.txt',
          targetPath: sampleDir,
          size: 22,
          downloadUrl: `${serverUrl}/relay/upload-src`,
        }));
        const upDeny = await waitFor(
          () => inboundMessages.find((m) => m.type === 'file.upload_error' && m.uploadId === 'win-deny-up'),
          10_000,
          'windows upload_fetch fail-closed error',
        );
        expect(upDeny.message).toBe('unsupported_platform');
        expect(upDeny.code).toBe('unsupported_platform');
        expect(readdirSync(sampleDir).some((n) => n.includes('win-deny.txt'))).toBe(false);

        connectedWs!.send(JSON.stringify({
          type: 'machine.exec',
          correlationId: 'exec-revoked-live',
          shell: execShell,
          command: timeoutCmd,
          timeoutMs: 10_000,
        }));
        await new Promise((r) => setTimeout(r, 80));

        const reconnectPromise = new Promise<WebSocket>((resolveWs) => {
          wss.once('connection', (ws) => resolveWs(ws));
        });
        connectedWs!.send(JSON.stringify({
          type: 'heartbeat_ack',
          serverId: 'srv_mismatch_revoked',
          abiProfile: 'edge',
          nodeId: '9876543210',
        }));
        const reconnectedWs = await reconnectPromise;
        await waitFor(
          () => inboundMessages.filter((m) => m.type === 'auth').length >= 2,
          10_000,
          'reconnect auth frame after revocation',
        );
        expect(inboundMessages.some((m) => m.type === 'machine.exec_result' && m.correlationId === 'exec-revoked-live')).toBe(false);

        const exitPromise = new Promise<number | null>((resolveExit) => {
          child.once('exit', (code) => resolveExit(code));
        });
        reconnectedWs.close(4003, 'revoked');
        const exitCode = await exitPromise;
        expect(exitCode).toBe(3);
      } else {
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

        // Start in-flight exec and slow upload, then revoke via mismatched heartbeat_ack -> must abort cleanly
        connectedWs!.send(JSON.stringify({
          type: 'machine.exec',
          correlationId: 'exec-revoked-live',
          shell: execShell,
          command: timeoutCmd,
          timeoutMs: 10_000,
        }));
        connectedWs!.send(JSON.stringify({
          type: 'file.upload_fetch',
          uploadId: 'up-revoked-live',
          filename: 'revoked-live.bin',
          originalName: 'revoked-live.bin',
          targetPath: sampleDir,
          size: 200,
          downloadUrl: `${serverUrl}/relay/slow-upload`,
        }));
        await waitFor(
          () => inboundMessages.some((m) => m.type === 'file.upload_progress' && m.uploadId === 'up-revoked-live'),
          10_000,
          'in-flight upload progress before revocation',
        );

        const reconnectPromise = new Promise<WebSocket>((resolveWs) => {
          wss.once('connection', (ws) => resolveWs(ws));
        });
        connectedWs!.send(JSON.stringify({
          type: 'heartbeat_ack',
          serverId: 'srv_mismatch_revoked',
          abiProfile: 'edge',
          nodeId: '9876543210',
        }));
        const reconnectedWs = await reconnectPromise;
        await waitFor(
          () => inboundMessages.filter((m) => m.type === 'auth').length >= 2,
          10_000,
          'reconnect auth frame after revocation',
        );
        expect(inboundMessages.some((m) => m.type === 'file.upload_done' && m.uploadId === 'up-revoked-live')).toBe(false);
        expect(inboundMessages.some((m) => m.type === 'machine.exec_result' && m.correlationId === 'exec-revoked-live')).toBe(false);
        const leftover = readdirSync(sampleDir);
        expect(leftover.some((n) => n.includes('revoked-live.bin'))).toBe(false);

        const exitPromise = new Promise<number | null>((resolveExit) => {
          child.once('exit', (code) => resolveExit(code));
        });
        reconnectedWs.close(4003, 'revoked');
        const exitCode = await exitPromise;
        expect(exitCode).toBe(3);
      }
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      wss.close();
      httpServer.close();
    }
  });

  it('performs DAEMON_UPGRADE against real Hono /api/enroll/v2/node-artifact route, verifies health-lease, and relaunches', async () => {
    const serverId = 'srv_ws_upgrade';
    const token = 'edge_upg_tok_123456';
    const stateDir = join(workDir, 'upg-state');
    const binDir = join(workDir, 'upg-bin');
    await mkdir(stateDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const stagedExeCopy = join(binDir, targetSpec.fileName);
    await copyFile(binaryPath, stagedExeCopy);
    const credPath = join(stateDir, 'credential.json');

    // Mount the REAL Hono createEnrollRoutes handler backed by ArtifactCatalog on distDir!
    const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;
    process.env.IMCODES_NODE_EXE_DIR = distDir;
    const app = new Hono();
    app.use('*', async (c, next) => {
      const mockDb = {
        queryOne: async (_sql: string, params: unknown[]) => {
          if (params[0] === serverId) {
            return {
              id: serverId,
              token_hash: sha256Hex(token),
              node_role: 'controlled',
              revoked_at: null,
              os: targetSpec.os,
              arch: targetSpec.arch,
              abi_profile: 'edge',
              owner_status: 'active',
            };
          }
          return null;
        },
        execute: async () => ({ changes: 1 }),
      };
      (c as unknown as { env: Record<string, unknown> }).env = { DB: mockDb };
      await next();
    });
    app.route('/api/enroll', createEnrollRoutes(createArtifactCatalog()));

    let wsCount = 0;
    let artifactRouteHitCount = 0;
    const msgs: Record<string, unknown>[] = [];
    let firstWs: WebSocket | null = null;
    let secondWsSeen = false;

    const httpServer = http.createServer(async (req, res) => {
      try {
        const url = `http://${req.headers.host || '127.0.0.1'}${req.url || '/'}`;
        const hdrs = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') hdrs.set(k, v);
        }
        const honoRes = await app.fetch(new Request(url, { method: req.method, headers: hdrs }));
        if (req.url?.startsWith('/api/enroll/v2/node-artifact') && honoRes.status === 200) {
          artifactRouteHitCount += 1;
          expect(honoRes.headers.get('x-imcodes-node-artifact-abi-profile')).toBe('edge');
          expect(honoRes.headers.get('x-imcodes-node-artifact-version')).toBe(pkgVersion);
          expect(honoRes.headers.get('x-imcodes-node-artifact-sha256')).toMatch(/^[a-f0-9]{64}$/);
        }
        const outHeaders: Record<string, string> = {};
        honoRes.headers.forEach((v, k) => { outHeaders[k] = v; });
        res.writeHead(honoRes.status, outHeaders);
        const buf = Buffer.from(await honoRes.arrayBuffer());
        res.end(buf);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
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

      if (!manifestPath.endsWith('.manifest.json')) {
        // Unsigned --smoke artifacts (Windows or macOS CI without signing secrets) lack a
        // release .manifest.json, so safe-self-upgrade hits the real /api/enroll/v2/node-artifact
        // endpoint and fails closed on HTTP 503.
        const blocked = await waitFor(
          () => msgs.find((m) => m.type === 'daemon.upgrade_blocked'),
          10_000,
          'smoke daemon.upgrade_blocked artifact_http_503',
        );
        expect(blocked.reason).toBe('artifact_http_503');
        expect(artifactRouteHitCount).toBe(0);
        expect(existsSync(`${stagedExeCopy}.upgrade-old`)).toBe(false);
        const resultRec = JSON.parse(await readFile(join(stateDir, 'last-upgrade-result.json'), 'utf8'));
        expect(resultRec.ok).toBe(false);
        expect(resultRec.rolledBack).toBe(false);
        expect(resultRec.reason).toBe('artifact_http_503');
        firstWs!.close(4003, 'smoke_upgrade_blocked_done');
        await firstExit;
      } else {
        await waitFor(
          () => msgs.some((m) => m.type === 'daemon.upgrading'),
          15_000,
          'daemon.upgrading',
        );
        expect(artifactRouteHitCount).toBe(1);

        await waitFor(() => secondWsSeen, 20_000, 'relaunched upgraded node WSS reconnect');
        await firstExit;

        const resultRec = JSON.parse(await readFile(join(stateDir, 'last-upgrade-result.json'), 'utf8'));
        expect(resultRec.ok).toBe(true);
        expect(resultRec.rolledBack).toBe(false);
        expect(existsSync(`${stagedExeCopy}.upgrade-old`)).toBe(false);
        expect(existsSync(`${stagedExeCopy.replace(/\.exe$/, '')}.manifest.json`)).toBe(true);
      }
    } finally {
      if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
      else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
      for (const client of wss.clients) {
        client.close(4003, 'test_cleanup');
      }
      if (child.exitCode === null) child.kill('SIGKILL');
      wss.close();
      httpServer.close();
    }
  });

  it('preserves single systemd MainPID across upgrade, rollback, and legacy-probe isolation on Linux', async () => {
    if (process.platform !== 'linux') return;
    const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    if (!xdgRuntimeDir) return;
    const hasSystemdUser = await new Promise<boolean>((resolve) => {
      const check = spawn('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' });
      check.once('exit', (code) => resolve(code === 0));
      check.once('error', () => resolve(false));
    });
    if (!hasSystemdUser) return;

    const unitName = `imcodes-edge-test-${Date.now()}-${process.pid}.service`;
    const unitDir = join(xdgRuntimeDir, 'systemd', 'user');
    const unitPath = join(unitDir, unitName);
    const sysDir = join(workDir, 'systemd-e2e');
    const stateDir = join(sysDir, 'state');
    const exeDir = join(sysDir, 'bin');
    const exeCopy = join(exeDir, targetSpec.fileName);
    const credPath = join(stateDir, 'credential.json');
    await mkdir(unitDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(exeDir, { recursive: true });
    await copyFile(binaryPath, exeCopy);
    await chmod(exeCopy, 0o755);

    // Prepare bad v2 artifact that prints wrong --version to test systemd exec rollback!
    const badExe = join(sysDir, 'bad-edge');
    await writeFile(badExe, '#!/bin/sh\necho 0.0.0-bad\n');
    await chmod(badExe, 0o755);

    const goodBytes = await readFile(binaryPath);
    const badBytes = await readFile(badExe);
    const serverId = `srv-sys-${Date.now()}`;
    const token = 'sys-token';
    let serveBadArtifact = false;

    const msgs: Array<{ wsIndex: number; msg: Record<string, unknown> }> = [];
    const sockets: Array<{ ws: import('ws').WebSocket; idx: number }> = [];
    let wsIdx = 0;

    const httpServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/enroll/v2/node-artifact') {
        const bytes = serveBadArtifact ? badBytes : goodBytes;
        const sha = createHash('sha256').update(bytes).digest('hex');
        const ver = serveBadArtifact ? '9.9.9' : pkgVersion;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-imcodes-node-artifact-abi-profile': 'edge',
          'x-imcodes-node-artifact-sha256': sha,
          'x-imcodes-node-artifact-filename': targetSpec.fileName,
          'x-imcodes-node-artifact-version': ver,
          'x-imcodes-node-artifact-size-bytes': String(bytes.length),
        });
        res.end(bytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (ws) => {
      const idx = ++wsIdx;
      sockets.push({ ws, idx });
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString('utf8')) as Record<string, unknown>;
        msgs.push({ wsIndex: idx, msg: m });
        if (m.type === 'auth') {
          ws.send(JSON.stringify({
            type: 'heartbeat_ack',
            serverId,
            abiProfile: 'edge',
            nodeId: '3234567890',
          }));
        } else if (m.type === 'daemon.upgrade_blocked' && serveBadArtifact) {
          ws.send(JSON.stringify({
            type: 'daemon.upgrade_blocked_ack',
            disposition: 'accepted',
          }));
        }
      });
    });

    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = (httpServer.address() as { port: number }).port;
    await writeFile(credPath, JSON.stringify({
      version: 2,
      serverId,
      serverUrl: `http://127.0.0.1:${port}`,
      token,
      installId: 'inst-sys-1',
      abiProfile: 'edge',
      nodeRole: 'controlled',
    }));

    // Write legacy-style unit (NO KillMode=process initially -> KillMode=control-group default)
    const legacyUnitContent = [
      '[Unit]',
      'Description=IM.codes Edge Controlled Node',
      '',
      '[Service]',
      'Type=simple',
      `ExecStart=${exeCopy} --headless --credential ${credPath} --state-dir ${stateDir}`,
      'Restart=always',
      'RestartSec=1',
      'WatchdogSec=30',
      'NotifyAccess=all',
      '',
    ].join('\n');
    await writeFile(unitPath, legacyUnitContent);

    const sysctl = (args: string[]) =>
      execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8' }).trim();

    try {
      sysctl(['daemon-reload']);
      sysctl(['start', unitName]);

      // Wait for first WS auth (note: probe child isn't running yet)
      await waitFor(() => msgs.some((e) => e.wsIndex === 1 && e.msg.type === 'auth'), 10_000, 'systemd initial auth');
      const mainPid1 = Number(sysctl(['show', '-p', 'MainPID', '--value', unitName]));
      expect(mainPid1).toBeGreaterThan(1);

      // True MainPID patches legacy unit to KillMode=process!
      await waitFor(
        async () => (await readFile(unitPath, 'utf8')).includes('KillMode=process'),
        10_000,
        'MainPID patches KillMode=process on unit',
      );

      // 1) Successful systemd upgrade -> probe (ws 2) then exec (ws 3) keeps EXACT SAME MainPID, zero duplicate instances!
      sockets[0]!.ws.send(JSON.stringify({ type: 'daemon.upgrade', targetVersion: pkgVersion }));
      await waitFor(
        () => {
          try {
            const rec = JSON.parse(readFileSync(join(stateDir, 'last-upgrade-result.json'), 'utf8'));
            return rec.ok === true && sockets.length >= 3 && msgs.some((e) => e.wsIndex === sockets.length && e.msg.type === 'auth');
          } catch {
            return false;
          }
        },
        20_000,
        'post-exec systemd WS reconnect and ok=true',
      );
      await waitFor(
        () => sockets.filter((s) => s.ws.readyState === s.ws.OPEN).length === 1,
        10_000,
        'single live WS socket after probe teardown',
      );
      const mainPidAfterUpgrade = Number(sysctl(['show', '-p', 'MainPID', '--value', unitName]));
      expect(mainPidAfterUpgrade).toBe(mainPid1);

      // 2) Failing upgrade inside systemd -> version_probe_failed rolls back to exeCopy, exec keeps MainPID,
      // replays daemon.upgrade_blocked and clears on daemon.upgrade_blocked_ack!
      serveBadArtifact = true;
      const openSock = sockets.find((s) => s.ws.readyState === s.ws.OPEN)!;
      const preRollbackWsCount = sockets.length;
      openSock.ws.send(JSON.stringify({ type: 'daemon.upgrade', targetVersion: '9.9.9' }));
      await waitFor(
        () => msgs.some((e) => e.wsIndex > preRollbackWsCount && e.msg.type === 'daemon.upgrade_blocked' && e.msg.reason === 'version_probe_failed'),
        20_000,
        'systemd rollback replayed daemon.upgrade_blocked',
      );
      await waitFor(
        () => JSON.parse(readFileSync(join(stateDir, 'last-upgrade-result.json'), 'utf8')).acknowledged === true,
        10_000,
        'systemd rollback result acknowledged=true',
      );
      const finalRec = JSON.parse(await readFile(join(stateDir, 'last-upgrade-result.json'), 'utf8'));
      expect(finalRec.ok).toBe(false);
      expect(finalRec.rolledBack).toBe(true);
      expect(finalRec.acknowledged).toBe(true);
      expect(Number(sysctl(['show', '-p', 'MainPID', '--value', unitName]))).toBe(mainPid1);

      // 3) Legacy->new non-MainPID child (without IMCODES_EDGE_UPGRADE_PROBE) spawned under a control-group unit
      // must NOT rewrite KillMode=process while the old MainPID owns the unit!
      const legacyUnitName = `imcodes-edge-legacy-probe-${Date.now()}-${process.pid}.service`;
      const legacyUnitPath = join(unitDir, legacyUnitName);
      const legacyStateDir = join(sysDir, 'legacy-probe-state');
      const legacyCredPath = join(legacyStateDir, 'credential.json');
      await mkdir(legacyStateDir, { recursive: true });
      await writeFile(legacyCredPath, JSON.stringify({
        version: 2,
        serverId,
        serverUrl: `http://127.0.0.1:${port}`,
        token,
        installId: 'inst-sys-legacy',
        abiProfile: 'edge',
        nodeRole: 'controlled',
      }));
      await writeFile(legacyUnitPath, [
        '[Unit]',
        'Description=IM.codes Edge Controlled Node',
        '',
        '[Service]',
        'Type=simple',
        `ExecStart=/bin/sh -c '"${exeCopy}" --headless --credential "${legacyCredPath}" --state-dir "${legacyStateDir}" & wait'`,
        'Restart=no',
        'NotifyAccess=all',
        '',
      ].join('\n'));
      try {
        sysctl(['daemon-reload']);
        const preChildWsCount = sockets.length;
        sysctl(['start', legacyUnitName]);
        await waitFor(
          () => msgs.some((e) => e.wsIndex > preChildWsCount && e.msg.type === 'auth'),
          10_000,
          'legacy non-MainPID child auth',
        );
        expect(await readFile(legacyUnitPath, 'utf8')).not.toContain('KillMode=process');
      } finally {
        try { execFileSync('systemctl', ['--user', 'stop', legacyUnitName], { stdio: 'ignore' }); } catch {}
        try { await rm(legacyUnitPath, { force: true }); } catch {}
        try { execFileSync('systemctl', ['--user', 'reset-failed', legacyUnitName], { stdio: 'ignore' }); } catch {}
        try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
      }
    } finally {
      try { execFileSync('systemctl', ['--user', 'stop', unitName], { stdio: 'ignore' }); } catch {}
      try { await rm(unitPath, { force: true }); } catch {}
      try { execFileSync('systemctl', ['--user', 'reset-failed', unitName], { stdio: 'ignore' }); } catch {}
      try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
      for (const client of wss.clients) {
        client.close(4003, 'test_cleanup');
      }
      wss.close();
      httpServer.close();
    }
  }, 60_000);

  it('enforces single-instance state_dir lock and refuses superseded .upgrade-old startup in compiled binary', async () => {
    const serverId = 'srv-edge-lock-e2e';
    const token = 'tok-edge-lock-e2e';
    const lockTestDir = join(workDir, `lock-e2e-${Date.now()}`);
    const stateDir = join(lockTestDir, 'state');
    const credPath = join(stateDir, 'credential.json');
    await mkdir(stateDir, { recursive: true });

    let authCount = 0;
    const httpServer = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', () => resolveListen()));
    const { port } = httpServer.address() as { port: number };
    const serverUrl = `http://127.0.0.1:${port}`;
    httpServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { type?: string };
          if (msg.type === 'auth') {
            authCount += 1;
          } else if (msg.type === 'heartbeat') {
            ws.send(JSON.stringify({
              type: 'heartbeat_ack',
              serverId,
              abiProfile: 'edge',
              nodeId: '9876543210',
              serverUrls: [serverUrl],
              serverTime: Date.now(),
              sentAt: Date.now(),
            }));
          }
        });
      });
    });

    await writeFile(credPath, JSON.stringify({
      version: 2,
      serverId,
      serverUrl,
      token,
      installId: 'inst-lock-e2e',
      abiProfile: 'edge',
      nodeRole: 'controlled',
    }));

    const daemon1 = spawn(binaryPath, ['--headless', '--credential', credPath, '--state-dir', stateDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let daemon2: ChildProcess | null = null;
    const exeCopy = join(lockTestDir, 'imcodes-edge-copy');
    const oldCopy = `${exeCopy}.upgrade-old`;
    try {
      await waitFor(() => authCount >= 1, 15_000, 'daemon1 ws auth');
      const lockPath = join(stateDir, 'edge-daemon.lock');
      await waitFor(() => existsSync(lockPath), 5_000, 'edge-daemon.lock created');
      const lockRec = JSON.parse(await readFile(lockPath, 'utf8')) as { pid: number; exe: string; startedAt: number };
      expect(lockRec.pid).toBe(daemon1.pid);
      expect(lockRec.startedAt).toBeGreaterThan(0);

      // Non-daemon --version succeeds immediately without colliding on edge-daemon.lock.
      expect(execFileSync(binaryPath, ['--version'], { encoding: 'utf8' }).trim()).toBe(pkgVersion);

      // Superseded .upgrade-old binary refuses to start immediately (exit 0, no WS auth).
      await copyFile(binaryPath, oldCopy);
      await chmod(oldCopy, 0o755);
      const oldRes = await new Promise<{ code: number | null; stderr: string }>((resolveOld) => {
        const child = spawn(oldCopy, ['--headless', '--credential', credPath, '--state-dir', stateDir], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr?.on('data', (d) => { stderr += d.toString(); });
        child.on('exit', (code) => resolveOld({ code, stderr }));
      });
      expect(oldRes.code).toBe(0);
      expect(oldRes.stderr).toContain('superseded');
      expect(authCount).toBe(1);

      // Duplicate non-MainPID daemon contends on edge-daemon.lock (~5s grace) and exits 0 cleanly.
      daemon2 = spawn(binaryPath, ['--headless', '--credential', credPath, '--state-dir', stateDir], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let d2Stderr = '';
      daemon2.stderr?.on('data', (d) => { d2Stderr += d.toString(); });
      const d2Exit = await new Promise<number | null>((resolveD2) => {
        daemon2!.on('exit', (code) => resolveD2(code));
      });
      expect(d2Exit).toBe(0);
      expect(d2Stderr).toContain('lock');
      expect(daemon1.exitCode).toBeNull();
      expect(authCount).toBe(1);
    } finally {
      try { daemon2?.kill('SIGKILL'); } catch {}
      try { daemon1.kill('SIGTERM'); } catch {}
      await new Promise<void>((r) => {
        if (daemon1.exitCode !== null) return r();
        daemon1.once('exit', () => r());
        setTimeout(() => { try { daemon1.kill('SIGKILL'); } catch {}; r(); }, 2000);
      });
      for (const client of wss.clients) {
        client.close(4003, 'test_cleanup');
      }
      wss.close();
      httpServer.close();
    }
  }, 30_000);
});
