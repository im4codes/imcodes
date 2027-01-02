import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MiniAppsRuntimeManager } from '../../../src/daemon/mini-apps/index.js';

const tempHomes: string[] = [];
const prevHome = process.env.IMCODES_HOME;

afterEach(() => {
  if (prevHome === undefined) delete process.env.IMCODES_HOME;
  else process.env.IMCODES_HOME = prevHome;
  while (tempHomes.length > 0) {
    rmSync(tempHomes.pop()!, { recursive: true, force: true });
  }
});

describe('MiniAppSupervisor live health refresh & exit guard', () => {
  it('tracks healthy -> 503 unhealthy -> healthy on the same PID and refuses isAppRunning after unexpected exit', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mini-apps-live-health-'));
    tempHomes.push(home);
    process.env.IMCODES_HOME = home;

    const manager = new MiniAppsRuntimeManager({
      bookmarkSync: null,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 50,
      stopGraceMs: 1_000,
      maxRestartsInWindow: 1,
      restartBackoffStepsMs: [500],
    });

    const entrySource = `
      import http from 'node:http';
      let mode = 200;
      const server = http.createServer((req, res) => {
        if (req.url === '/api/health') {
          res.writeHead(mode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: mode === 200, storage: 'sqlite' }));
          return;
        }
        if (req.url === '/__mode/503') { mode = 503; res.end('ok'); return; }
        if (req.url === '/__mode/200') { mode = 200; res.end('ok'); return; }
        if (req.url === '/__crash') { res.end('bye'); setTimeout(() => process.exit(1), 10); return; }
        res.writeHead(404); res.end();
      });
      server.listen(Number(process.env.PORT), '127.0.0.1');
    `;

    const hit = (port: number, path: string) => new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
    });

    try {
      const rec = await manager.createApp({
        id: 'live-probe-app',
        name: 'Live Probe App',
        files: { 'server.mjs': entrySource },
        startImmediately: true,
      });
      const initialPid = rec.runtime.pid;
      const port = rec.runtime.port!;
      expect(rec.runtime.state).toBe('healthy');
      expect(rec.runtime.storage).toBe('sqlite');
      expect(manager.isAppRunning('live-probe-app')).toBe(true);

      // Flip health endpoint to 503 on the SAME running PID.
      await hit(port, '/__mode/503');
      const degraded = await manager.refreshHealth('live-probe-app', { force: true });
      expect(degraded.pid).toBe(initialPid);
      expect(degraded.state).toBe('unhealthy');
      expect(degraded.lastError).toContain('503');

      // Flip back to 200 on the SAME running PID.
      await hit(port, '/__mode/200');
      const recovered = await manager.refreshHealth('live-probe-app', { force: true });
      expect(recovered.pid).toBe(initialPid);
      expect(recovered.state).toBe('healthy');
      expect(recovered.lastError).toBeNull();

      // Crash the app so it enters crash_loop_backoff while retaining its last assigned port.
      await hit(port, '/__crash');
      const deadline = Date.now() + 4_000;
      let finalStatus = manager.getRuntimeSnapshot()['live-probe-app']!;
      while (Date.now() < deadline && finalStatus.state !== 'crash_loop_backoff') {
        await new Promise((r) => setTimeout(r, 40));
        finalStatus = manager.getRuntimeSnapshot()['live-probe-app']!;
      }
      expect(finalStatus.state).toBe('crash_loop_backoff');
      expect(finalStatus.pid).toBeNull();
      expect(finalStatus.port).toBe(port);
      expect(manager.isAppRunning('live-probe-app')).toBe(false);
    } finally {
      await manager.stopAllApps();
    }
  });
});
