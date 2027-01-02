import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LIVE_CONTROL_SETUP_BACKEND_PORT,
  LIVE_CONTROL_SETUP_CONFIG_FILE,
  LIVE_CONTROL_SETUP_MANAGED_BY,
  LIVE_CONTROL_SETUP_MANAGED_MARKER,
  LIVE_CONTROL_SETUP_WORKER_PORT,
  buildMiniCpmControlScript,
  buildMiniCpmDeployScript,
  getMiniCpmRequiredModelFiles,
  parseMiniCpmControlOutput,
  parseMiniCpmDeployOutput,
  type LiveControlSetupQuant,
} from '../../shared/live-control-setup-script.js';
import { buildPosixHelpers } from '../../shared/live-control-setup-templates.js';

function runBash(script: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to get ephemeral port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

// Allocate four distinct ephemeral loopback ports so tests never collide with
// a live MiniCPM-o instance on the host (8066/8067/19095/22465) or concurrent CI runners.
async function getUnusedPortSet(): Promise<{
  port: number;
  internalGatewayPort: number;
  workerPort: number;
  backendPort: number;
}> {
  const sockets: Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < 4; i += 1) {
      const srv = createServer();
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        throw new Error('Failed to allocate ephemeral port set');
      }
      sockets.push(srv);
      ports.push(addr.port);
    }
  } finally {
    await Promise.all(sockets.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  }
  return {
    port: ports[0]!,
    internalGatewayPort: ports[1]!,
    workerPort: ports[2]!,
    backendPort: ports[3]!,
  };
}

function startHealthServer(body: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Invalid server address'));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function writeManagedFixture(
  dir: string,
  quant: LiveControlSetupQuant,
  port: number,
  healthBody: string,
  opts: {
    backendMode?: 'healthy' | 'down' | 'init_fail' | 'init_flag' | 'slow';
  } = {},
) {
  const backendMode = opts.backendMode ?? 'healthy';
  mkdirSync(join(dir, 'pids'), { recursive: true });
  writeFileSync(
    join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER),
    JSON.stringify({ managedBy: LIVE_CONTROL_SETUP_MANAGED_BY, installDir: dir, createdAt: new Date().toISOString() }),
  );
  writeFileSync(
    join(dir, LIVE_CONTROL_SETUP_CONFIG_FILE),
    JSON.stringify({ managedBy: LIVE_CONTROL_SETUP_MANAGED_BY, installDir: dir, port, quant, mirror: 'modelscope' }),
  );

  // Create mock venv python that runs gateway.py / worker.py cleanly.
  const venvBin = join(dir, '.venv', 'bin');
  mkdirSync(venvBin, { recursive: true });
  const fakePy = join(venvBin, 'python');
  writeFileSync(fakePy, `#!/usr/bin/env bash\nexec python3 "$@"\n`);
  chmodSync(fakePy, 0o755);

  // Create mock llama-omni-server that logs args, serves /health & POST /v1/stream/omni_init on --port.
  const omniDir = join(dir, 'llama.cpp-omni', 'build', 'bin');
  mkdirSync(omniDir, { recursive: true });
  const omniBin = join(omniDir, 'llama-omni-server');
  const eventsLog = join(dir, 'events.log');
  const argsLog = join(dir, 'llama-args.log');
  const initBodyLog = join(dir, 'omni-init.json');
  writeFileSync(
    omniBin,
    [
      '#!/usr/bin/env python3',
      'import http.server, json, os, signal, sys, time',
      `ARGS_LOG = ${JSON.stringify(argsLog)}`,
      `EVENTS_LOG = ${JSON.stringify(eventsLog)}`,
      `INIT_LOG = ${JSON.stringify(initBodyLog)}`,
      `INIT_FLAG = ${JSON.stringify(join(dir, 'init-enabled.flag'))}`,
      `MODE = ${JSON.stringify(backendMode)}`,
      'args = sys.argv[1:]',
      'open(ARGS_LOG, "a").write(" ".join(args) + "\\n")',
      `bport = int(args[args.index("--port") + 1]) if "--port" in args else ${LIVE_CONTROL_SETUP_BACKEND_PORT}`,
      'if MODE == "down":',
      '    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))',
      '    while True: time.sleep(1)',
      'if MODE == "slow":',
      '    time.sleep(2.5)',
      'class H(http.server.BaseHTTPRequestHandler):',
      '    def do_GET(self):',
      '        if self.path == "/health":',
      '            open(EVENTS_LOG, "a").write("backend_health\\n")',
      '            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b\'{"status":"ok"}\')',
      '        else:',
      '            self.send_response(404); self.end_headers()',
      '    def do_POST(self):',
      '        if self.path == "/v1/stream/omni_init":',
      '            ln = int(self.headers.get("Content-Length", "0"))',
      '            body = self.rfile.read(ln).decode("utf-8")',
      '            open(INIT_LOG, "a").write(body + "\\n")',
      '            open(EVENTS_LOG, "a").write("omni_init\\n")',
      '            ok = (MODE == "init_flag" and os.path.isfile(INIT_FLAG)) or (MODE not in ("init_fail", "init_flag"))',
      '            self.send_response(200 if ok else 500); self.send_header("Content-Type", "application/json"); self.end_headers()',
      '            self.wfile.write(b\'{"success":true}\' if ok else b\'{"success":false,"error":"init_boom"}\')',
      '        else:',
      '            self.send_response(404); self.end_headers()',
      '    def log_message(self, *a): pass',
      'srv = http.server.HTTPServer(("127.0.0.1", bport), H)',
      'signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))',
      'srv.serve_forever()',
    ].join('\n'),
  );
  chmodSync(omniBin, 0o755);

  // Create mock gateway.py serving healthBody on --port and logging health checks.
  const cppDir = join(dir, 'MiniCPM-o-Demo', 'cpp');
  mkdirSync(cppDir, { recursive: true });
  writeFileSync(
    join(cppDir, 'gateway.py'),
    [
      'import http.server, signal, sys',
      `EVENTS_LOG = ${JSON.stringify(eventsLog)}`,
      'args = sys.argv[1:]',
      'port = int(args[args.index("--port") + 1])',
      `BODY = ${JSON.stringify(healthBody)}.encode("utf-8")`,
      'class H(http.server.BaseHTTPRequestHandler):',
      '    def do_GET(self):',
      '        if self.path == "/health":',
      '            open(EVENTS_LOG, "a").write("gateway_health\\n")',
      '            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(BODY)',
      '        else:',
      '            self.send_response(404); self.end_headers()',
      '    def log_message(self, *a): pass',
      'srv = http.server.HTTPServer(("127.0.0.1", port), H)',
      'signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))',
      'srv.serve_forever()',
    ].join('\n'),
  );
  writeFileSync(
    join(cppDir, 'worker.py'),
    'import signal, time, sys\nsignal.signal(signal.SIGTERM, lambda *_: sys.exit(0))\nwhile True:\n    time.sleep(1)\n',
  );

  // Create all required model files for the specified quant.
  const modelDir = join(dir, 'models', 'MiniCPM-o-5_5-gguf');
  for (const rel of getMiniCpmRequiredModelFiles(quant)) {
    const full = join(modelDir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, 'stub');
  }
}

describe.skipIf(process.platform === 'win32')('shared/live-control-setup-script POSIX runtime behavior', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  const mkTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-lc-setup-'));
    tempDirs.push(dir);
    return dir;
  };

  async function waitForReadyAndLockReleased(
    dir: string,
    timeoutMs = 15_000,
    intervalMs = 150,
  ): Promise<void> {
    const statePath = join(dir, 'setup-state.json');
    const lockPath = join(dir, '.lock');
    const deadline = Date.now() + timeoutMs;
    let lastState: { phase?: string; error?: string | null } | null = null;
    let lastLockExists = false;
    while (Date.now() < deadline) {
      if (existsSync(statePath)) {
        lastState = JSON.parse(readFileSync(statePath, 'utf8')) as { phase?: string; error?: string | null };
        if (lastState.phase === 'failed') {
          throw new Error(`Detached run failed: ${JSON.stringify(lastState)}`);
        }
        lastLockExists = existsSync(lockPath);
        if (lastState.phase === 'ready' && !lastLockExists) {
          return;
        }
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(
      `Timed out waiting for ready with .lock released (lastState=${JSON.stringify(lastState)}, lockExists=${lastLockExists})`,
    );
  }

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        if (existsSync(join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER))) {
          rmSync(join(dir, '.lock'), { recursive: true, force: true });
          await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, port: 8066 }));
        }
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses non-empty unmanaged directories without modifying existing files', async () => {
    const dir = mkTemp();
    const sentinel = join(dir, 'manual-install.txt');
    writeFileSync(sentinel, 'do-not-touch');

    const deployRes = await runBash(buildMiniCpmDeployScript({ os: 'linux', installDir: dir, port: 18066 }));
    expect(deployRes.code).toBe(1);
    expect(parseMiniCpmDeployOutput(deployRes.stdout)).toMatchObject({ ok: false, started: false, error: 'directory_not_managed' });
    expect(readFileSync(sentinel, 'utf8')).toBe('do-not-touch');
    expect(existsSync(join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER))).toBe(false);

    const startRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port: 18066 }));
    expect(startRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(startRes.stdout)).toMatchObject({ ok: false, error: 'directory_not_managed' });
    expect(readFileSync(sentinel, 'utf8')).toBe('do-not-touch');

    const stopRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, port: 18066 }));
    expect(stopRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(stopRes.stdout)).toMatchObject({ ok: false, error: 'directory_not_managed' });
  });

  it('enforces unified active lock across deploy and control and reclaims stale locks', async () => {
    const dir = mkTemp();
    writeFileSync(
      join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER),
      JSON.stringify({ managedBy: LIVE_CONTROL_SETUP_MANAGED_BY, installDir: dir }),
    );
    mkdirSync(join(dir, '.lock'), { recursive: true });

    // 1. Live matching deploy lock blocks BOTH deploy and control start/stop.
    const holder = spawn('bash', ['-c', 'sleep 30; true # deploy.sh'], { stdio: 'ignore' });
    try {
      expect(holder.pid).toBeDefined();
      writeFileSync(
        join(dir, '.lock', 'owner.json'),
        JSON.stringify({ role: 'deploy', pid: holder.pid, startTime: '', command: 'deploy.sh', needle: 'deploy.sh' }),
      );
      const deployRes = await runBash(buildMiniCpmDeployScript({ os: 'linux', installDir: dir, port: 18066 }));
      expect(deployRes.code).toBe(1);
      expect(parseMiniCpmDeployOutput(deployRes.stdout)).toMatchObject({ ok: false, started: false, alreadyRunning: true, lockBusy: true, error: 'lock_busy' });

      const startRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port: 18066 }));
      expect(startRes.code).toBe(1);
      expect(parseMiniCpmControlOutput(startRes.stdout)).toMatchObject({ ok: false, error: 'lock_busy' });

      const stopRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, port: 18066 }));
      expect(stopRes.code).toBe(1);
      expect(parseMiniCpmControlOutput(stopRes.stdout)).toMatchObject({ ok: false, error: 'lock_busy' });
    } finally {
      try { holder.kill('SIGKILL'); } catch { /* ignore */ }
    }

    // 2. Stale lock (dead PID or mismatched startTime) is automatically reclaimed!
    writeFileSync(
      join(dir, '.lock', 'owner.json'),
      JSON.stringify({ role: 'deploy', pid: 999999, startTime: 'Mon Jan  1 00:00:00 1990', command: 'deploy.sh', needle: 'deploy.sh' }),
    );
    const stopAfterStale = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, port: 18066 }));
    expect(stopAfterStale.code).toBe(0);
    expect(parseMiniCpmControlOutput(stopAfterStale.stdout)?.ok).toBe(true);
    expect(existsSync(join(dir, '.lock'))).toBe(false);
  });

  it('never kills a recycled/unrelated PID on stop', async () => {
    const dir = mkTemp();
    mkdirSync(join(dir, 'pids'), { recursive: true });
    writeFileSync(
      join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER),
      JSON.stringify({ managedBy: LIVE_CONTROL_SETUP_MANAGED_BY, installDir: dir }),
    );
    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      expect(sleeper.pid).toBeDefined();
      writeFileSync(
        join(dir, 'pids', 'gateway.json'),
        JSON.stringify({ pid: sleeper.pid, name: 'gateway', startTime: 'Mon Jan  1 00:00:00 1990', command: 'gateway.py --port 8066' }),
      );
      const stopRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, port: 18066 }));
      expect(stopRes.code).toBe(0);
      expect(parseMiniCpmControlOutput(stopRes.stdout)?.ok).toBe(true);
      expect(existsSync(join(dir, 'pids', 'gateway.json'))).toBe(false);
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
    } finally {
      try { sleeper.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('fails closed on missing binaries or missing required auxiliary model assets', async () => {
    const dir = mkTemp();
    const port = await getUnusedPort();
    writeManagedFixture(dir, 'Q4_K_M', port, '{"status":"healthy","workers":1,"available_workers":1}');

    rmSync(join(dir, 'models', 'MiniCPM-o-5_5-gguf', 'token2wav-gguf', 'prompt_cache.gguf'));
    const partialRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port, waitSeconds: 10 }));
    expect(partialRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(partialRes.stdout)).toMatchObject({ ok: false, error: 'missing_model_assets' });

    rmSync(join(dir, 'llama.cpp-omni', 'build', 'bin', 'llama-omni-server'));
    const noBinRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port, waitSeconds: 10 }));
    expect(noBinRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(noBinRes.stdout)).toMatchObject({ ok: false, error: 'missing_binaries' });
  });

  it('rejects HTTP 200 without workers >= 1, uninitialized backend, and failed omni_init', async () => {
    const srv = await startHealthServer('{"status":"healthy","workers":0,"available_workers":0}');
    servers.push(srv.server);
    const statusRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'status', installDir: mkTemp(), port: srv.port }));
    expect(statusRes.code).toBe(0);
    expect(parseMiniCpmControlOutput(statusRes.stdout)?.health.ok).toBe(false);

    // Gateway healthy with workers=1, but backend llama-omni-server NOT listening -> MUST fail!
    const downDir = mkTemp();
    const downPorts = await getUnusedPortSet();
    writeManagedFixture(downDir, 'Q4_K_M', downPorts.port, '{"status":"healthy","workers":1,"available_workers":1}', { backendMode: 'down' });
    const downRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: downDir, ...downPorts, waitSeconds: 3 }));
    expect(downRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(downRes.stdout)).toMatchObject({ ok: false, error: 'backend_health_timeout' });
    await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: downDir, ...downPorts }));

    // Backend /health ok, but POST /v1/stream/omni_init fails -> MUST fail!
    const failInitDir = mkTemp();
    const failInitPorts = await getUnusedPortSet();
    writeManagedFixture(failInitDir, 'Q4_K_M', failInitPorts.port, '{"status":"healthy","workers":1,"available_workers":1}', { backendMode: 'init_fail' });
    const failInitRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: failInitDir, ...failInitPorts, waitSeconds: 10 }));
    expect(failInitRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(failInitRes.stdout)).toMatchObject({ ok: false, error: 'omni_init_failed' });
    await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: failInitDir, ...failInitPorts }));
  }, 30_000);

  it('orders backend health -> omni_init -> gateway health, reuses Q8_0 without re-init, restarts, and stops cleanly', async () => {
    const dir = mkTemp();
    const ports = await getUnusedPortSet();
    writeManagedFixture(dir, 'Q8_0', ports.port, '{"status":"healthy","workers":1,"available_workers":1}');

    const start1 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(start1.code).toBe(0);
    const start1Parsed = parseMiniCpmControlOutput(start1.stdout);
    expect(start1Parsed).toMatchObject({ ok: true, action: 'start', quant: 'Q8_0' });
    expect(start1Parsed?.health.ok).toBe(true);
    expect(readFileSync(join(dir, 'llama-args.log'), 'utf8')).toContain('MiniCPM-o-5_5-Q8_0.gguf');

    // Verify exact order: backend_health -> omni_init -> gateway_health.
    const events = readFileSync(join(dir, 'events.log'), 'utf8').trim().split('\n');
    const firstBh = events.indexOf('backend_health');
    const firstInit = events.indexOf('omni_init');
    const firstGw = events.indexOf('gateway_health');
    expect(firstBh).toBeGreaterThanOrEqual(0);
    expect(firstInit).toBeGreaterThan(firstBh);
    expect(firstGw).toBeGreaterThan(firstInit);

    const initPayload = JSON.parse(readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n')[0]!);
    expect(initPayload).toMatchObject({ media_type: 2, use_tts: true, duplex_mode: true, fc_mode: true });

    const pid1 = JSON.parse(readFileSync(join(dir, 'pids', 'gateway.json'), 'utf8')) as { pid: number };
    expect(pid1.pid).toBeGreaterThan(0);

    // Second start is idempotent, keeps same gateway PID, and does NOT call omni_init again.
    const initCountBefore = readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n').length;
    const start2 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(start2.code).toBe(0);
    const pid2 = JSON.parse(readFileSync(join(dir, 'pids', 'gateway.json'), 'utf8')) as { pid: number };
    expect(pid2.pid).toBe(pid1.pid);
    expect(readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n').length).toBe(initCountBefore);

    // Restart keeps Q8_0 and produces a new healthy gateway PID.
    const restart = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'restart', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(restart.code).toBe(0);
    expect(parseMiniCpmControlOutput(restart.stdout)).toMatchObject({ ok: true, action: 'restart', quant: 'Q8_0' });
    const pid3 = JSON.parse(readFileSync(join(dir, 'pids', 'gateway.json'), 'utf8')) as { pid: number };
    expect(pid3.pid).not.toBe(pid1.pid);

    // Stop cleanly terminates all managed processes and removes PID JSONs.
    const stop = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, ...ports }));
    expect(stop.code).toBe(0);
    expect(existsSync(join(dir, 'pids', 'gateway.json'))).toBe(false);
    expect(existsSync(join(dir, 'pids', 'worker.json'))).toBe(false);
    expect(existsSync(join(dir, 'pids', 'llama.json'))).toBe(false);
  }, 30_000);

  it('launches detached remote control cleanly for slow startups and releases lock on ready', async () => {
    const dir = mkTemp();
    const ports = await getUnusedPortSet();
    writeManagedFixture(dir, 'Q4_K_M', ports.port, '{"status":"healthy","workers":1,"available_workers":1}', { backendMode: 'slow' });

    const launched = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, detached: true, waitSeconds: 20 }));
    expect(launched.code).toBe(0);
    const parsed = parseMiniCpmControlOutput(launched.stdout);
    expect(parsed).toMatchObject({ ok: true, action: 'start', pending: true, started: true });
    expect(parsed?.pid).toBeGreaterThan(0);

    // Poll setup-state.json until ready AND .lock is released by the EXIT trap (slow backend takes ~2.5s).
    await waitForReadyAndLockReleased(dir);

    const stop = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, ...ports }));
    expect(stop.code).toBe(0);
  }, 30_000);

  it('retries omni_init after failure even when llama stays alive, then records bound omni-init.json and skips re-init', async () => {
    const dir = mkTemp();
    const ports = await getUnusedPortSet();
    writeManagedFixture(dir, 'Q4_K_M', ports.port, '{"status":"healthy","workers":1,"available_workers":1}', { backendMode: 'init_flag' });

    // 1. First start without flag -> fails omni_init_failed, leaves llama alive, no omni-init.json.
    const s1 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(s1.code).toBe(1);
    expect(parseMiniCpmControlOutput(s1.stdout)).toMatchObject({ ok: false, error: 'omni_init_failed' });
    expect(existsSync(join(dir, 'pids', 'omni-init.json'))).toBe(false);
    const llamaPid1 = (JSON.parse(readFileSync(join(dir, 'pids', 'llama.json'), 'utf8')) as { pid: number }).pid;
    expect(readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n')).toHaveLength(1);

    // 2. Second start with same alive llama and flag still missing -> MUST retry omni_init and fail (NOT ready!).
    const s2 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(s2.code).toBe(1);
    expect(parseMiniCpmControlOutput(s2.stdout)).toMatchObject({ ok: false, error: 'omni_init_failed' });
    expect(existsSync(join(dir, 'pids', 'omni-init.json'))).toBe(false);
    const llamaPid2 = (JSON.parse(readFileSync(join(dir, 'pids', 'llama.json'), 'utf8')) as { pid: number }).pid;
    expect(llamaPid2).toBe(llamaPid1);
    expect(readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n')).toHaveLength(2);

    // 3. Enable init flag and start -> succeeds and writes bound pids/omni-init.json.
    writeFileSync(join(dir, 'init-enabled.flag'), '1');
    const s3 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(s3.code).toBe(0);
    expect(parseMiniCpmControlOutput(s3.stdout)).toMatchObject({ ok: true, action: 'start', quant: 'Q4_K_M' });
    expect(readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n')).toHaveLength(3);
    const rec = JSON.parse(readFileSync(join(dir, 'pids', 'omni-init.json'), 'utf8')) as {
      llamaPid: number;
      llamaStartTime: string;
      quant: string;
      backendPort: number;
    };
    expect(rec.llamaPid).toBe(llamaPid1);
    expect(rec.quant).toBe('Q4_K_M');
    expect(rec.backendPort).toBe(ports.backendPort);

    // 4. Fourth start -> reuses healthy initialized backend without calling omni_init again.
    const s4 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 15 }));
    expect(s4.code).toBe(0);
    expect(readFileSync(join(dir, 'omni-init.json'), 'utf8').trim().split('\n')).toHaveLength(3);
  }, 30_000);

  it('respects fresh empty lock grace window, reclaims aged empty lock, and serializes concurrent stale-lock reclaimers', async () => {
    const dir = mkTemp();
    const helpers = buildPosixHelpers({
      os: 'linux',
      port: 18066,
      installDir: dir,
      mirror: 'modelscope',
      quant: 'Q4_K_M',
      dirExpr: `'${dir}'`,
      probeMarker: 'P',
      deployMarker: 'D',
      controlMarker: 'C',
      managedBy: LIVE_CONTROL_SETUP_MANAGED_BY,
      managedMarker: LIVE_CONTROL_SETUP_MANAGED_MARKER,
      configFile: LIVE_CONTROL_SETUP_CONFIG_FILE,
      internalGatewayPort: 18067,
      workerPort: LIVE_CONTROL_SETUP_WORKER_PORT,
      backendPort: LIVE_CONTROL_SETUP_BACKEND_PORT,
      quantFiles: { Q4_K_M: 'a.gguf', Q8_0: 'b.gguf' },
      requiredAssets: [],
      requiredFiles: [],
      repoId: 'r',
      llamaRepoUrl: 'u1',
      demoRepoUrl: 'u2',
    }).join('\n');

    const preamble = [
      'set -eu',
      `LC_DIR='${dir}'`,
      'LC_PORT=18066',
      'LC_QUANT=Q4_K_M',
      'LC_MIRROR=modelscope',
      helpers,
    ].join('\n');

    // 1. Fresh empty .lock dir (no owner.json, age < 2s) -> owner alive prints initializing and acquire fails without deleting .lock.
    mkdirSync(join(dir, '.lock'), { recursive: true });
    const aliveRes = await runBash(`${preamble}\nlc_lock_owner_alive`);
    expect(aliveRes.code).toBe(0);
    expect(aliveRes.stdout.trim()).toBe('initializing');

    const acqFresh = await runBash(`${preamble}\nif lc_acquire_lock control ""; then echo ACQ_OK; else echo ACQ_BUSY; fi`);
    expect(acqFresh.stdout.trim()).toBe('ACQ_BUSY');
    expect(existsSync(join(dir, '.lock'))).toBe(true);

    // 2. Aged empty .lock dir (> 2s old) -> reclaimed and acquired cleanly.
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(join(dir, '.lock'), oldTime, oldTime);
    const acqAged = await runBash(`${preamble}\nif lc_acquire_lock control ""; then echo ACQ_OK; lc_release_lock_if_owned; else echo ACQ_BUSY; fi`);
    expect(acqAged.stdout.trim()).toBe('ACQ_OK');
    expect(existsSync(join(dir, '.lock'))).toBe(false);

    // 3. Six concurrent reclaimers racing on a stale lock -> EXACTLY 1 succeeds and 5 fail.
    mkdirSync(join(dir, '.lock'), { recursive: true });
    writeFileSync(
      join(dir, '.lock', 'owner.json'),
      JSON.stringify({ role: 'deploy', pid: 999999, startTime: 'Mon Jan  1 00:00:00 1990', command: 'deploy.sh', needle: 'deploy.sh' }),
    );
    const racers = await Promise.all(
      Array.from({ length: 6 }, () => runBash(`${preamble}\nif lc_acquire_lock control ""; then echo WIN; sleep 0.6; lc_release_lock_if_owned; else echo LOSE; fi`)),
    );
    const wins = racers.filter((r) => r.stdout.trim() === 'WIN').length;
    const losses = racers.filter((r) => r.stdout.trim() === 'LOSE').length;
    expect(wins).toBe(1);
    expect(losses).toBe(5);
    expect(existsSync(join(dir, '.lock'))).toBe(false);

    // 4. Legacy leftover .lock.reclaim directory AND SIGKILLed flock holder must NEVER permanently block recovery.
    mkdirSync(join(dir, '.lock'), { recursive: true });
    utimesSync(join(dir, '.lock'), oldTime, oldTime);
    mkdirSync(join(dir, '.lock.reclaim'), { recursive: true });
    const flockHolder = spawn(
      'python3',
      ['-c', 'import fcntl, os, sys, time; fd=os.open(sys.argv[1], os.O_CREAT|os.O_RDWR, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); print("LOCKED", flush=True); time.sleep(30)', join(dir, '.lock.reclaim.lock')],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      await new Promise<void>((resolve) => {
        flockHolder.stdout!.once('data', () => resolve());
      });
      // While flock holder is alive, concurrent acquire MUST fail cleanly (serialized).
      const whileHeld = await runBash(`${preamble}\nif lc_acquire_lock control ""; then echo ACQ_OK; else echo ACQ_BUSY; fi`);
      expect(whileHeld.stdout.trim()).toBe('ACQ_BUSY');
      expect(existsSync(join(dir, '.lock'))).toBe(true);
    } finally {
      flockHolder.kill('SIGKILL');
      await new Promise<void>((resolve) => flockHolder.once('exit', () => resolve()));
    }
    // Immediately after SIGKILL of the reclaimer (with legacy .lock.reclaim dir still present), next acquire succeeds!
    const afterCrash = await runBash(`${preamble}\nif lc_acquire_lock control ""; then echo ACQ_OK; lc_release_lock_if_owned; else echo ACQ_BUSY; fi`);
    expect(afterCrash.stdout.trim()).toBe('ACQ_OK');
    expect(existsSync(join(dir, '.lock'))).toBe(false);
  }, 20_000);

  it('matches long command paths (>100 chars) under narrow COLUMNS=40 without truncation via ps -ww', async () => {
    const baseDir = mkTemp();
    const longDir = join(baseDir, `lc-long-${'a'.repeat(105)}`);
    mkdirSync(longDir, { recursive: true });
    const needle = `${longDir}/target-marker.py`;
    const helpers = buildPosixHelpers({
      os: 'linux',
      port: 18066,
      installDir: longDir,
      mirror: 'modelscope',
      quant: 'Q4_K_M',
      dirExpr: `'${longDir}'`,
      probeMarker: 'P',
      deployMarker: 'D',
      controlMarker: 'C',
      managedBy: LIVE_CONTROL_SETUP_MANAGED_BY,
      managedMarker: LIVE_CONTROL_SETUP_MANAGED_MARKER,
      configFile: LIVE_CONTROL_SETUP_CONFIG_FILE,
      internalGatewayPort: 18067,
      workerPort: LIVE_CONTROL_SETUP_WORKER_PORT,
      backendPort: LIVE_CONTROL_SETUP_BACKEND_PORT,
      quantFiles: { Q4_K_M: 'a.gguf', Q8_0: 'b.gguf' },
      requiredAssets: [],
      requiredFiles: [],
      repoId: 'r',
      llamaRepoUrl: 'u1',
      demoRepoUrl: 'u2',
    }).join('\n');
    const preamble = [
      'set -eu',
      'export COLUMNS=40',
      `LC_DIR='${longDir}'`,
      'LC_PORT=18066',
      'LC_QUANT=Q4_K_M',
      'LC_MIRROR=modelscope',
      helpers,
    ].join('\n');

    const holder = spawn('python3', ['-c', 'import time; time.sleep(30)', needle], { stdio: 'ignore' });
    try {
      expect(holder.pid).toBeDefined();
      expect(needle.length).toBeGreaterThan(100);
      const pidFile = join(longDir, 'pids', 'gateway.json');
      const recRes = await runBash(
        `${preamble}\nlc_record_pid gateway ${holder.pid} '${needle}'\nprintf '%s' "$LC_CMD"`,
        { COLUMNS: '40' },
      );
      expect(recRes.code).toBe(0);
      expect(recRes.stdout).toContain(needle);

      const verifyRes = await runBash(`${preamble}\nlc_verify_pid_file '${pidFile}' '${needle}'`, { COLUMNS: '40' });
      expect(verifyRes.code).toBe(0);
      expect(verifyRes.stdout.trim()).toBe(String(holder.pid));

      mkdirSync(join(longDir, '.lock'), { recursive: true });
      const recorded = JSON.parse(readFileSync(pidFile, 'utf8')) as { startTime: string };
      writeFileSync(
        join(longDir, '.lock', 'owner.json'),
        JSON.stringify({ role: 'deploy', pid: holder.pid, startTime: recorded.startTime, command: needle, needle }),
      );
      const ownerRes = await runBash(`${preamble}\nlc_lock_owner_alive`, { COLUMNS: '40' });
      expect(ownerRes.code).toBe(0);
      expect(ownerRes.stdout.trim()).toBe('deploy');
    } finally {
      holder.kill('SIGKILL');
      await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
    }
  }, 20_000);

  it('spawns, restarts, stops, and deploys cleanly even when nohup fails with exit 127 (macOS LaunchDaemon simulation), handles spaces/env, and cleans up locks on spawn failure', async () => {
    // Keep the managed dir directly in tempDirs so afterEach always stops detached children even on assertion failure.
    const dir = mkTemp();
    const shimDir = mkTemp();
    const spacedDir = join(mkTemp(), 'MiniCPM o dir');
    mkdirSync(spacedDir, { recursive: true });
    const fakeNohup = join(shimDir, 'nohup');
    writeFileSync(fakeNohup, '#!/usr/bin/env bash\necho "nohup: can\'t detach from console: No such process" >&2\nexit 127\n');
    chmodSync(fakeNohup, 0o755);
    const brokenEnv = { PATH: `${shimDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };

    const ports = await getUnusedPortSet();
    writeManagedFixture(dir, 'Q4_K_M', ports.port, JSON.stringify({ status: 'healthy', workers: 1, available_workers: 1 }));

    // 1. Foreground start succeeds despite broken nohup shim.
    const startRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, waitSeconds: 20 }), brokenEnv);
    expect(startRes.code, startRes.stderr).toBe(0);
    expect(parseMiniCpmControlOutput(startRes.stdout)).toMatchObject({ ok: true, action: 'start' });

    // Confirm spawned processes live in a detached session and inherited exported env vars via lc_spawn_detached.
    const helpers = buildPosixHelpers({
      os: 'linux',
      port: ports.port,
      installDir: dir,
      mirror: 'modelscope',
      quant: 'Q4_K_M',
      dirExpr: `'${dir}'`,
      probeMarker: 'P',
      deployMarker: 'D',
      controlMarker: 'C',
      managedBy: LIVE_CONTROL_SETUP_MANAGED_BY,
      managedMarker: LIVE_CONTROL_SETUP_MANAGED_MARKER,
      configFile: LIVE_CONTROL_SETUP_CONFIG_FILE,
      internalGatewayPort: ports.internalGatewayPort,
      workerPort: ports.workerPort,
      backendPort: ports.backendPort,
      quantFiles: { Q4_K_M: 'a.gguf', Q8_0: 'b.gguf' },
      requiredAssets: [],
      requiredFiles: [],
      repoId: 'r',
      llamaRepoUrl: 'u1',
      demoRepoUrl: 'u2',
    }).join('\n');
    const envCheck = await runBash(
      [
        'set -eu',
        `LC_DIR='${dir}'`,
        `LC_PORT=${ports.port}`,
        'LC_QUANT=Q4_K_M',
        'LC_MIRROR=modelscope',
        'export OMNI_HOST=127.0.0.1 LLAMA_MOE_CACHE=1',
        helpers,
        `PID=$(lc_spawn_detached '${spacedDir}/env probe.log' python3 -c "import os,sys,time; print(os.getsid(0), os.environ.get('OMNI_HOST'), os.environ.get('LLAMA_MOE_CACHE'), sys.argv[1], flush=True); time.sleep(0.3)" 'arg with space & $sym')`,
        'echo "PARENT_SID=$(python3 -c \'import os; print(os.getsid(0))\') CHILD_PID=$PID"',
      ].join('\n'),
      brokenEnv,
    );
    expect(envCheck.code, envCheck.stderr).toBe(0);
    await new Promise((r) => setTimeout(r, 450));
    const envOut = readFileSync(join(spacedDir, 'env probe.log'), 'utf8').trim();
    const parts = envOut.split(' ');
    const [childSid, omniHost, moeCache] = parts;
    const argRest = parts.slice(3).join(' ');
    const parentSidMatch = /PARENT_SID=(\d+)/.exec(envCheck.stdout);
    const childPidMatch = /CHILD_PID=(\d+)/.exec(envCheck.stdout);
    expect(childSid).toBe(childPidMatch?.[1]);
    expect(childSid).not.toBe(parentSidMatch?.[1]);
    expect(omniHost).toBe('127.0.0.1');
    expect(moeCache).toBe('1');
    expect(argRest).toBe('arg with space & $sym');

    // 2. Real launcher spawn failures (unwritable log path = directory) fail closed with spawn_failed,
    //    preserve setup-state.json error, and leave zero leaked .lock.
    mkdirSync(join(dir, 'control.log'), { recursive: true });
    const badCtrl = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, detached: true, waitSeconds: 20 }), brokenEnv);
    expect(badCtrl.code).toBe(1);
    expect(parseMiniCpmControlOutput(badCtrl.stdout)).toMatchObject({ ok: false, error: 'spawn_failed' });
    expect(JSON.parse(readFileSync(join(dir, 'setup-state.json'), 'utf8'))).toMatchObject({ phase: 'failed', error: 'spawn_failed' });
    expect(existsSync(join(dir, '.lock'))).toBe(false);
    rmSync(join(dir, 'control.log'), { recursive: true, force: true });

    mkdirSync(join(dir, 'setup.log'), { recursive: true });
    const badDeploy = await runBash(buildMiniCpmDeployScript({ os: 'linux', installDir: dir, ...ports, quant: 'Q4_K_M', mirror: 'modelscope', waitSeconds: 20 }), brokenEnv);
    expect(badDeploy.code).toBe(1);
    expect(parseMiniCpmDeployOutput(badDeploy.stdout)).toMatchObject({ ok: false, started: false, error: 'spawn_failed' });
    expect(JSON.parse(readFileSync(join(dir, 'setup-state.json'), 'utf8'))).toMatchObject({ phase: 'failed', error: 'spawn_failed' });
    expect(existsSync(join(dir, '.lock'))).toBe(false);
    rmSync(join(dir, 'setup.log'), { recursive: true, force: true });

    // 3. Restart & stop succeed cleanly under broken nohup shim.
    const restartRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'restart', installDir: dir, ...ports, waitSeconds: 20 }), brokenEnv);
    expect(restartRes.code, restartRes.stderr).toBe(0);
    expect(parseMiniCpmControlOutput(restartRes.stdout)).toMatchObject({ ok: true, action: 'restart' });

    const stopRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, ...ports }), brokenEnv);
    expect(stopRes.code, stopRes.stderr).toBe(0);
    expect(parseMiniCpmControlOutput(stopRes.stdout)).toMatchObject({ ok: true, action: 'stop' });

    // 4. Detached start succeeds cleanly, hands off lock, reaches ready, and releases .lock under broken nohup shim.
    const detachedRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, ...ports, detached: true, waitSeconds: 20 }), brokenEnv);
    expect(detachedRes.code, detachedRes.stderr).toBe(0);
    const detachedParsed = parseMiniCpmControlOutput(detachedRes.stdout);
    expect(detachedParsed).toMatchObject({ ok: true, action: 'start', started: true });
    expect(detachedParsed?.pid).toBeGreaterThan(0);
    await waitForReadyAndLockReleased(dir);

    const stopAfterDetached = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, ...ports }), brokenEnv);
    expect(stopAfterDetached.code, stopAfterDetached.stderr).toBe(0);

    // 5. Real deploy script handoff succeeds cleanly under broken nohup shim (pre-populated repo markers & stub assets).
    // Provide a local cmake shim so isolated runners without global cmake in PATH still validate deploy handoff
    // (the llama-omni-server stub binary is already pre-populated by writeManagedFixture).
    const fakeCmake = join(shimDir, 'cmake');
    writeFileSync(fakeCmake, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(fakeCmake, 0o755);
    mkdirSync(join(dir, 'llama.cpp-omni', '.git'), { recursive: true });
    mkdirSync(join(dir, 'MiniCPM-o-Demo', '.git'), { recursive: true });
    const deployRes = await runBash(buildMiniCpmDeployScript({ os: 'linux', installDir: dir, ...ports, quant: 'Q4_K_M', mirror: 'modelscope', waitSeconds: 20 }), brokenEnv);
    expect(deployRes.code, deployRes.stderr).toBe(0);
    const deployParsed = parseMiniCpmDeployOutput(deployRes.stdout);
    expect(deployParsed).toMatchObject({ ok: true, started: true });
    expect(deployParsed?.pid).toBeGreaterThan(0);
    await waitForReadyAndLockReleased(dir);

    const finalStop = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, ...ports }), brokenEnv);
    expect(finalStop.code, finalStop.stderr).toBe(0);
  }, 60_000);

  it('inherits handed-off lock reliably across launcher exit races, delayed handoff, fresh empty lock, launcher crash, and live contention', async () => {
    const dir = mkTemp();
    const helpers = buildPosixHelpers({
      os: 'linux',
      port: 18066,
      installDir: dir,
      mirror: 'modelscope',
      quant: 'Q4_K_M',
      dirExpr: `'${dir}'`,
      probeMarker: 'P',
      deployMarker: 'D',
      controlMarker: 'C',
      managedBy: LIVE_CONTROL_SETUP_MANAGED_BY,
      managedMarker: LIVE_CONTROL_SETUP_MANAGED_MARKER,
      configFile: LIVE_CONTROL_SETUP_CONFIG_FILE,
      internalGatewayPort: 18067,
      workerPort: LIVE_CONTROL_SETUP_WORKER_PORT,
      backendPort: LIVE_CONTROL_SETUP_BACKEND_PORT,
      quantFiles: { Q4_K_M: 'a.gguf', Q8_0: 'b.gguf' },
      requiredAssets: [],
      requiredFiles: [],
      repoId: 'r',
      llamaRepoUrl: 'u1',
      demoRepoUrl: 'u2',
    }).join('\n');
    const preamble = [
      'set -eu',
      `LC_DIR='${dir}'`,
      'LC_PORT=18066',
      'LC_QUANT=Q4_K_M',
      'LC_MIRROR=modelscope',
      helpers,
    ].join('\n');

    // 1. Fresh empty .lock dir (transient missing owner.json) populated to child PID after 150ms -> child must inherit, not fail.
    mkdirSync(join(dir, '.lock'), { recursive: true });
    const freshChild = spawn(
      'bash',
      ['-c', `${preamble}\nif lc_inherit_or_acquire_lock deploy deploy.sh; then echo INHERITED; lc_release_lock_if_owned; else echo FAILED; fi # deploy.sh`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let freshOut = '';
    freshChild.stdout.on('data', (c) => { freshOut += c.toString('utf8'); });
    setTimeout(() => {
      writeFileSync(
        join(dir, '.lock', 'owner.json'),
        JSON.stringify({ role: 'deploy', pid: freshChild.pid, startTime: '', command: 'deploy.sh', needle: 'deploy.sh' }),
      );
    }, 150);
    await new Promise<void>((resolve) => freshChild.once('close', () => resolve()));
    expect(freshOut.trim()).toBe('INHERITED');
    expect(existsSync(join(dir, '.lock'))).toBe(false);

    // 2. Repeated rapid handoff-and-immediate-launcher-exit race (the TOCTOU window where parent writes child PID and exits).
    for (let i = 0; i < 12; i += 1) {
      const raceRes = await runBash([
        preamble,
        'lc_acquire_lock "launcher" ""',
        'CHILD_SCRIPT="$LC_DIR/race-deploy.sh"',
        'cat >"$CHILD_SCRIPT" <<\'__RACE_EOF__\'',
        '#!/usr/bin/env bash',
        'set -eu',
        `LC_DIR='${dir}'`,
        'LC_PORT=18066',
        'LC_QUANT=Q4_K_M',
        'LC_MIRROR=modelscope',
        helpers,
        'if lc_inherit_or_acquire_lock "deploy" "race-deploy.sh"; then',
        '  echo "OK" >"$LC_DIR/race.out"',
        '  lc_release_lock_if_owned',
        'else',
        '  echo "FAIL" >"$LC_DIR/race.out"',
        'fi',
        '__RACE_EOF__',
        'chmod +x "$CHILD_SCRIPT"',
        'rm -f "$LC_DIR/race.out"',
        'CPID=$(lc_spawn_detached "$LC_DIR/race.log" bash "$CHILD_SCRIPT")',
        `sleep 0.0${(i % 4) + 1}`,
        'lc_write_lock_owner "deploy" "$CPID" "race-deploy.sh"',
      ].join('\n'));
      expect(raceRes.code, raceRes.stderr).toBe(0);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (!existsSync(join(dir, 'race.out')) || existsSync(join(dir, '.lock')))) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(join(dir, 'race.out')), `iteration ${i}`).toBe(true);
      expect(readFileSync(join(dir, 'race.out'), 'utf8').trim(), `iteration ${i}`).toBe('OK');
      expect(existsSync(join(dir, '.lock')), `iteration ${i}`).toBe(false);
    }

    // 3. Delayed launcher handoff (> 2.5s under load) still inherits cleanly instead of expiring early.
    const slowLauncher = spawn('sleep', ['10'], { stdio: 'ignore' });
    try {
      mkdirSync(join(dir, '.lock'), { recursive: true });
      writeFileSync(
        join(dir, '.lock', 'owner.json'),
        JSON.stringify({ role: 'launcher', pid: slowLauncher.pid, startTime: '', command: 'sleep 10', needle: '' }),
      );
      const slowChild = spawn(
        'bash',
        ['-c', `${preamble}\nif lc_inherit_or_acquire_lock deploy deploy.sh; then echo SLOW_OK; lc_release_lock_if_owned; else echo SLOW_FAIL; fi # deploy.sh`],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let slowOut = '';
      slowChild.stdout.on('data', (c) => { slowOut += c.toString('utf8'); });
      setTimeout(() => {
        writeFileSync(
          join(dir, '.lock', 'owner.json'),
          JSON.stringify({ role: 'deploy', pid: slowChild.pid, startTime: '', command: 'deploy.sh', needle: 'deploy.sh' }),
        );
        try { slowLauncher.kill('SIGKILL'); } catch { /* ignore */ }
      }, 2_600);
      await new Promise<void>((resolve) => slowChild.once('close', () => resolve()));
      expect(slowOut.trim()).toBe('SLOW_OK');
      expect(existsSync(join(dir, '.lock'))).toBe(false);
    } finally {
      try { slowLauncher.kill('SIGKILL'); } catch { /* ignore */ }
    }

    // 4. Dead launcher without handoff is reclaimed cleanly; live non-launcher owner fails fast (< 2s); aged empty lock reclaims fast (< 2s).
    mkdirSync(join(dir, '.lock'), { recursive: true });
    writeFileSync(
      join(dir, '.lock', 'owner.json'),
      JSON.stringify({ role: 'launcher', pid: 999999, startTime: 'Mon Jan  1 00:00:00 1990', command: 'bash', needle: '' }),
    );
    const deadLauncherRes = await runBash(`${preamble}\nif lc_inherit_or_acquire_lock deploy deploy.sh; then echo RECLAIMED; lc_release_lock_if_owned; else echo FAIL; fi`);
    expect(deadLauncherRes.stdout.trim()).toBe('RECLAIMED');
    expect(existsSync(join(dir, '.lock'))).toBe(false);

    const otherOwner = spawn('bash', ['-c', 'sleep 30; true # deploy.sh'], { stdio: 'ignore' });
    try {
      mkdirSync(join(dir, '.lock'), { recursive: true });
      writeFileSync(
        join(dir, '.lock', 'owner.json'),
        JSON.stringify({ role: 'deploy', pid: otherOwner.pid, startTime: '', command: 'deploy.sh', needle: 'deploy.sh' }),
      );
      const t0 = Date.now();
      const busyRes = await runBash(`${preamble}\nif lc_inherit_or_acquire_lock deploy deploy.sh; then echo ACQ; else echo BUSY; fi`);
      expect(busyRes.stdout.trim()).toBe('BUSY');
      expect(Date.now() - t0).toBeLessThan(3_000);
    } finally {
      try { otherOwner.kill('SIGKILL'); } catch { /* ignore */ }
      rmSync(join(dir, '.lock'), { recursive: true, force: true });
    }

    mkdirSync(join(dir, '.lock'), { recursive: true });
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(join(dir, '.lock'), oldTime, oldTime);
    const tAged = Date.now();
    const agedRes = await runBash(`${preamble}\nif lc_inherit_or_acquire_lock deploy deploy.sh; then echo AGED_OK; lc_release_lock_if_owned; else echo AGED_FAIL; fi`);
    expect(agedRes.stdout.trim()).toBe('AGED_OK');
    expect(Date.now() - tAged).toBeLessThan(3_000);
    expect(existsSync(join(dir, '.lock'))).toBe(false);
  }, 30_000);
});
