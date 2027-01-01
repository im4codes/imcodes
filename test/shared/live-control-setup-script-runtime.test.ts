import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LIVE_CONTROL_SETUP_CONFIG_FILE,
  LIVE_CONTROL_SETUP_MANAGED_BY,
  LIVE_CONTROL_SETUP_MANAGED_MARKER,
  buildMiniCpmControlScript,
  buildMiniCpmDeployScript,
  getMiniCpmRequiredModelFiles,
  parseMiniCpmControlOutput,
  parseMiniCpmDeployOutput,
  type LiveControlSetupQuant,
} from '../../shared/live-control-setup-script.js';

function runBash(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] });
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

function writeManagedFixture(dir: string, quant: LiveControlSetupQuant, port: number, healthBody: string) {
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
  writeFileSync(
    fakePy,
    `#!/usr/bin/env bash\nexec python3 "$@"\n`,
  );
  chmodSync(fakePy, 0o755);

  // Create mock llama-omni-server that logs its args and stays alive.
  const omniDir = join(dir, 'llama.cpp-omni', 'build', 'bin');
  mkdirSync(omniDir, { recursive: true });
  const omniBin = join(omniDir, 'llama-omni-server');
  writeFileSync(
    omniBin,
    `#!/usr/bin/env bash\necho "$@" >> "${join(dir, 'llama-args.log')}"\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n`,
  );
  chmodSync(omniBin, 0o755);

  // Create mock gateway.py serving healthBody on --port.
  const cppDir = join(dir, 'MiniCPM-o-Demo', 'cpp');
  mkdirSync(cppDir, { recursive: true });
  writeFileSync(
    join(cppDir, 'gateway.py'),
    [
      'import http.server, signal, sys',
      'args = sys.argv[1:]',
      'port = int(args[args.index("--port") + 1])',
      `BODY = ${JSON.stringify(healthBody)}.encode("utf-8")`,
      'class H(http.server.BaseHTTPRequestHandler):',
      '    def do_GET(self):',
      '        if self.path == "/health":',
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

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      // Stop any leftover fixture services via generated stop script before cleanup.
      try {
        if (existsSync(join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER))) {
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

  it('serializes concurrent deploy and control via atomic .lock', async () => {
    const dir = mkTemp();
    writeFileSync(
      join(dir, LIVE_CONTROL_SETUP_MANAGED_MARKER),
      JSON.stringify({ managedBy: LIVE_CONTROL_SETUP_MANAGED_BY, installDir: dir }),
    );
    mkdirSync(join(dir, '.lock'));

    const deployRes = await runBash(buildMiniCpmDeployScript({ os: 'linux', installDir: dir, port: 18066 }));
    expect(deployRes.code).toBe(0);
    expect(parseMiniCpmDeployOutput(deployRes.stdout)).toMatchObject({ ok: true, started: false, alreadyRunning: true, lockBusy: true });

    const ctrlRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port: 18066 }));
    expect(ctrlRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(ctrlRes.stdout)).toMatchObject({ ok: false, error: 'lock_busy' });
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
      // Stale record deleted, unrelated sleep process still alive!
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

    // Remove one auxiliary asset -> must fail with missing_model_assets.
    rmSync(join(dir, 'models', 'MiniCPM-o-5_5-gguf', 'token2wav-gguf', 'prompt_cache.gguf'));
    const partialRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port }));
    expect(partialRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(partialRes.stdout)).toMatchObject({ ok: false, error: 'missing_model_assets' });

    // Remove llama-omni-server -> must fail with missing_binaries.
    rmSync(join(dir, 'llama.cpp-omni', 'build', 'bin', 'llama-omni-server'));
    const noBinRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port }));
    expect(noBinRes.code).toBe(1);
    expect(parseMiniCpmControlOutput(noBinRes.stdout)).toMatchObject({ ok: false, error: 'missing_binaries' });
  });

  it('rejects HTTP 200 without workers >= 1 as not ready', async () => {
    const srv = await startHealthServer('{"status":"healthy","workers":0,"available_workers":0}');
    servers.push(srv.server);
    const statusRes = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'status', installDir: mkTemp(), port: srv.port }));
    expect(statusRes.code).toBe(0);
    expect(parseMiniCpmControlOutput(statusRes.stdout)?.health.ok).toBe(false);
  });

  it('uses persisted Q8_0 config, reuses healthy instances idempotently, restarts, and stops cleanly', async () => {
    const dir = mkTemp();
    const port = await getUnusedPort();
    writeManagedFixture(dir, 'Q8_0', port, '{"status":"healthy","workers":1,"available_workers":1}');

    const start1 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port }));
    expect(start1.code).toBe(0);
    const start1Parsed = parseMiniCpmControlOutput(start1.stdout);
    expect(start1Parsed).toMatchObject({ ok: true, action: 'start', quant: 'Q8_0' });
    expect(start1Parsed?.health.ok).toBe(true);
    expect(readFileSync(join(dir, 'llama-args.log'), 'utf8')).toContain('MiniCPM-o-5_5-Q8_0.gguf');

    const pid1 = JSON.parse(readFileSync(join(dir, 'pids', 'gateway.json'), 'utf8')) as { pid: number; startTime: string };
    expect(pid1.pid).toBeGreaterThan(0);

    // Second start is idempotent and keeps the exact same gateway PID.
    const start2 = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'start', installDir: dir, port }));
    expect(start2.code).toBe(0);
    const pid2 = JSON.parse(readFileSync(join(dir, 'pids', 'gateway.json'), 'utf8')) as { pid: number };
    expect(pid2.pid).toBe(pid1.pid);

    // Restart keeps Q8_0 and produces a new healthy gateway PID.
    const restart = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'restart', installDir: dir, port }));
    expect(restart.code).toBe(0);
    expect(parseMiniCpmControlOutput(restart.stdout)).toMatchObject({ ok: true, action: 'restart', quant: 'Q8_0' });
    const pid3 = JSON.parse(readFileSync(join(dir, 'pids', 'gateway.json'), 'utf8')) as { pid: number };
    expect(pid3.pid).not.toBe(pid1.pid);

    // Stop cleanly terminates all managed processes and removes PID JSONs.
    const stop = await runBash(buildMiniCpmControlScript({ os: 'linux', action: 'stop', installDir: dir, port }));
    expect(stop.code).toBe(0);
    expect(existsSync(join(dir, 'pids', 'gateway.json'))).toBe(false);
    expect(existsSync(join(dir, 'pids', 'worker.json'))).toBe(false);
    expect(existsSync(join(dir, 'pids', 'llama.json'))).toBe(false);
  }, 30_000);
});
