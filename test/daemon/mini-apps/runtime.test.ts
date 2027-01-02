import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MiniAppError,
  type MiniAppPortChangeEvent,
} from '../../../shared/mini-apps.js';
import {
  MiniAppLogRotator,
  readMiniAppLogTail,
} from '../../../src/daemon/mini-apps/log-rotator.js';
import {
  MiniAppsRuntimeManager,
  buildStarterTemplateFiles,
} from '../../../src/daemon/mini-apps/index.js';
import { buildMiniAppChildEnv } from '../../../src/daemon/mini-apps/supervisor.js';
import { suppressSqliteExperimentalWarning } from '../../../src/util/suppress-sqlite-warning.js';

const require = createRequire(import.meta.url);

function parseUstarEntries(tarGz: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(tarGz);
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const magic = header.subarray(257, 263).toString('ascii');
    expect(magic).toBe('ustar\0');
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeOctal = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal || '0', 8);
    offset += 512;
    files.set(fullName, Buffer.from(tar.subarray(offset, offset + size)));
    const pad = (512 - (size % 512)) % 512;
    offset += size + pad;
  }
  return files;
}

function reserveLoopbackPort(port = 0): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function httpRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('Mini-Apps Runtime (Phase 1A)', () => {
  let tempHome = '';
  let outsideDir = '';
  let prevImcodesHome: string | undefined;
  let manager: MiniAppsRuntimeManager | null = null;
  let activeServers: net.Server[] = [];

  beforeEach(() => {
    prevImcodesHome = process.env.IMCODES_HOME;
    tempHome = mkdtempSync(join(tmpdir(), 'imcodes-miniapps-home-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapps-outside-'));
    process.env.IMCODES_HOME = tempHome;
    activeServers = [];
  });

  afterEach(async () => {
    if (manager) {
      await manager.stopAllApps();
      manager = null;
    }
    for (const srv of activeServers) {
      await closeServer(srv);
    }
    activeServers = [];
    if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = prevImcodesHome;
    rmSync(tempHome, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it('isolates all state inside IMCODES_HOME and rejects traversal and symlink escapes', async () => {
    manager = new MiniAppsRuntimeManager({ minPort: 18500, maxPort: 18510 });
    expect(manager.store.getAppsRootDir()).toBe(join(tempHome, 'apps'));

    await expect(manager.createApp({
      id: '../escape',
      name: 'Bad',
      files: { 'server.mjs': 'console.log(1);' },
    })).rejects.toMatchObject({ code: 'invalid_app_id' });

    await expect(manager.createApp({
      id: 'bad-files',
      name: 'Bad Files',
      files: { 'server.mjs': 'console.log(1);', '../outside.txt': 'nope' },
    })).rejects.toMatchObject({ code: 'invalid_path' });

    await expect(manager.createApp({
      id: 'bad-win-path',
      name: 'Bad Win Path',
      files: { 'server.mjs': 'console.log(1);', 'C:\\Windows\\Temp\\x.txt': 'nope' },
    })).rejects.toMatchObject({ code: 'invalid_path' });

    await expect(manager.createApp({
      id: 'bad-null',
      name: 'Bad Null',
      files: { 'server.mjs': 'console.log(1);', 'a\0b.txt': 'nope' },
    })).rejects.toMatchObject({ code: 'invalid_path' });

    // Confirm failed creations left zero partial directories behind.
    expect(existsSync(join(tempHome, 'apps', 'bad-files'))).toBe(false);
    expect(existsSync(join(tempHome, 'apps', 'bad-win-path'))).toBe(false);

    // Symlinked app directory outside apps root must be rejected on read, start, logs, backup, uninstall.
    const appsRoot = manager.store.ensureAppsRootReal();
    const secretFile = join(outsideDir, 'secret.txt');
    writeFileSync(secretFile, 'do-not-delete');
    symlinkSync(outsideDir, join(appsRoot, 'sym-app'));

    await expect(manager.getApp('sym-app')).rejects.toMatchObject({ code: 'symlink_escape' });
    await expect(manager.startApp('sym-app')).rejects.toMatchObject({ code: 'symlink_escape' });
    await expect(manager.readLogs('sym-app')).rejects.toMatchObject({ code: 'symlink_escape' });
    await expect(manager.exportBackup('sym-app')).rejects.toMatchObject({ code: 'symlink_escape' });
    await expect(manager.uninstallApp('sym-app')).rejects.toMatchObject({ code: 'symlink_escape' });
    expect(readFileSync(secretFile, 'utf8')).toBe('do-not-delete');
  });

  it('auto-bumps on real OS-bound TCP port conflicts and fails with port_exhausted when full', async () => {
    const portChanges: MiniAppPortChangeEvent[] = [];
    const occupied = await reserveLoopbackPort(0);
    activeServers.push(occupied.server);
    const p1 = occupied.port;

    // Pick a contiguous 3-port window inside the canonical 18400-18999 range.
    let pBase = -1;
    for (let cand = 18600; cand <= 18990; cand += 3) {
      const probes: net.Server[] = [];
      let ok = true;
      for (let off = 0; off < 3; off += 1) {
        try {
          const s = await reserveLoopbackPort(cand + off);
          probes.push(s.server);
        } catch {
          ok = false;
          break;
        }
      }
      for (const s of probes) await closeServer(s);
      if (ok) {
        pBase = cand;
        break;
      }
    }
    expect(pBase).toBeGreaterThanOrEqual(18400);

    const blocker = await reserveLoopbackPort(pBase);
    activeServers.push(blocker.server);

    manager = new MiniAppsRuntimeManager({
      minPort: pBase,
      maxPort: pBase + 2,
      onPortChanged: (ev) => portChanges.push(ev),
    });

    // App created on pBase+1 while pBase is OS-occupied.
    const created = await manager.createApp({
      id: 'bump-app',
      name: 'Bump App',
      port: pBase,
    });
    expect(created.manifest.port).not.toBe(pBase);
    expect(created.manifest.port).toBeGreaterThanOrEqual(pBase + 1);
    expect(created.manifest.port).toBeLessThanOrEqual(pBase + 2);

    // Force persisted port back to occupied pBase, then startApp -> must bump, persist, and emit event.
    await manager.updateApp('bump-app', { port: pBase });
    const started = await manager.startApp('bump-app');
    expect(started.state).toBe('healthy');
    expect(started.port).not.toBe(pBase);
    expect(portChanges.some((e) => e.appId === 'bump-app' && e.previousPort === pBase && e.port === started.port)).toBe(true);
    const reloaded = await manager.getApp('bump-app');
    expect(reloaded.manifest.port).toBe(started.port);
    const registry = await manager.store.readRegistry();
    expect(registry.apps['bump-app']?.port).toBe(started.port);
    expect(p1).toBeGreaterThan(0);

    // Exhaustion check with deterministic busy probe.
    const exhaustedManager = new MiniAppsRuntimeManager({
      minPort: 18990,
      maxPort: 18992,
      probePort: async () => false,
    });
    await expect(exhaustedManager.createApp({
      id: 'no-port-app',
      name: 'No Port',
    })).rejects.toMatchObject({ code: 'port_exhausted' });
    expect(existsSync(join(tempHome, 'apps', 'no-port-app'))).toBe(false);
  });

  it('rotates logs across <=3 bounded files and reads chronological tail', () => {
    const appDir = join(tempHome, 'rot-app');
    mkdirSync(appDir, { recursive: true });
    const rotator = new MiniAppLogRotator({ appDirReal: appDir, maxFileBytes: 1024, maxFiles: 3 });
    for (let i = 0; i < 120; i += 1) {
      rotator.append(`line-${String(i).padStart(3, '0')}-padding-payload-0123456789\n`);
    }
    rotator.close();

    const files = readdirSync(join(appDir, 'logs')).sort();
    expect(files).toEqual(['app.log', 'app.log.1', 'app.log.2']);
    for (const file of files) {
      expect(statSync(join(appDir, 'logs', file)).size).toBeLessThanOrEqual(1024);
    }

    const tail = readMiniAppLogTail(appDir, 5, { maxFiles: 3 });
    expect(tail).toHaveLength(5);
    expect(tail[4]).toContain('line-119-');
    expect(tail[0]).toContain('line-115-');
  });

  it('strips daemon secrets from child env and enforces crash-loop backoff with timer cancel on stop', async () => {
    const env = buildMiniAppChildEnv({
      appId: 'env-test',
      appDir: '/tmp/app',
      dataDir: '/tmp/app/data',
      port: 18442,
      staticEnv: {
        APP_LABEL: 'safe',
        FOO_SECRET: 'strip',
        PORT: '1',
        HOST: '0.0.0.0',
      },
      inheritedEnv: {
        PATH: process.env.PATH,
        IMCODES_DAEMON_TOKEN: 'daemon-secret',
        JWT_SIGNING_KEY: 'jwt-secret',
        ANTHROPIC_API_KEY: 'anthropic-secret',
        FOO_SECRET: 'foo-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        UNLISTED_INTERNAL_VAR: 'nope',
      },
    });
    expect(env.APP_LABEL).toBe('safe');
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.PORT).toBe('18442');
    expect(env.IMCODES_APP_ID).toBe('env-test');
    expect(env.IMCODES_DAEMON_TOKEN).toBeUndefined();
    expect(env.JWT_SIGNING_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.FOO_SECRET).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.UNLISTED_INTERNAL_VAR).toBeUndefined();

    // Real process verifying secrets in parent process.env do NOT leak to child.
    const prevTok = process.env.IMCODES_DAEMON_TOKEN;
    const prevJwt = process.env.JWT_SIGNING_KEY;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevSec = process.env.FOO_SECRET;
    process.env.IMCODES_DAEMON_TOKEN = 'must-not-leak-tok';
    process.env.JWT_SIGNING_KEY = 'must-not-leak-jwt';
    process.env.ANTHROPIC_API_KEY = 'must-not-leak-ant';
    process.env.FOO_SECRET = 'must-not-leak-sec';

    try {
      manager = new MiniAppsRuntimeManager({
        startupTimeoutMs: 5_000,
        healthPollIntervalMs: 50,
        stopGraceMs: 500,
        restartBackoffStepsMs: [80, 120, 160],
        maxRestartsInWindow: 3,
        restartWindowMs: 30_000,
        healthyResetMs: 250,
      });

      const envProbeServer = `
        import http from 'node:http';
        const port = Number(process.env.PORT);
        const srv = http.createServer((req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            host: process.env.HOST,
            hasTok: 'IMCODES_DAEMON_TOKEN' in process.env,
            hasJwt: 'JWT_SIGNING_KEY' in process.env,
            hasKey: 'ANTHROPIC_API_KEY' in process.env,
            hasSec: 'FOO_SECRET' in process.env,
            custom: process.env.SAFE_VAR || null,
          }));
        });
        srv.listen(port, '127.0.0.1');
        process.on('SIGTERM', () => srv.close(() => process.exit(0)));
      `;
      const created = await manager.createApp({
        id: 'env-probe',
        name: 'Env Probe',
        env: { SAFE_VAR: 'hello' },
        files: { 'server.mjs': envProbeServer },
      });

      // Concurrent start calls must serialize cleanly into a single PID.
      const [s1, s2] = await Promise.all([
        manager.startApp('env-probe'),
        manager.startApp('env-probe'),
      ]);
      expect(s1.state).toBe('healthy');
      expect(s2.state).toBe('healthy');
      expect(s1.pid).toBe(s2.pid);

      const probe = await httpRequest(created.manifest.port!, '/api/health');
      expect(JSON.parse(probe.text)).toEqual({
        ok: true,
        host: '127.0.0.1',
        hasTok: false,
        hasJwt: false,
        hasKey: false,
        hasSec: false,
        custom: 'hello',
      });

      await manager.uninstallApp('env-probe');
      expect(existsSync(join(tempHome, 'apps', 'env-probe'))).toBe(false);

      // Crash-loop app: immediately logs and exits code 1 until crash_loop_backoff.
      await manager.createApp({
        id: 'crasher',
        name: 'Crasher',
        files: {
          'server.mjs': `console.error('boom-crash-line'); process.exit(1);\n`,
        },
      });
      await expect(manager.startApp('crasher')).rejects.toBeInstanceOf(MiniAppError);

      let status = manager.supervisor.getAppStatus('crasher');
      const deadline = Date.now() + 5_000;
      while (status.state !== 'crash_loop_backoff' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        status = manager.supervisor.getAppStatus('crasher');
      }
      expect(status.state).toBe('crash_loop_backoff');
      expect(status.restartCountInWindow).toBe(3);
      expect(status.nextRetryAt).toBeNull();
      expect(status.crashLogTail.some((line) => line.includes('boom-crash-line'))).toBe(true);

      // Stopping during backoff cancels pending retry cleanly.
      await manager.createApp({
        id: 'cancel-backoff',
        name: 'Cancel Backoff',
        files: {
          'server.mjs': `console.log('retry-tick'); process.exit(1);\n`,
        },
      });
      await expect(manager.startApp('cancel-backoff')).rejects.toBeInstanceOf(MiniAppError);
      await manager.stopApp('cancel-backoff');
      const stoppedStatus = manager.supervisor.getAppStatus('cancel-backoff');
      await new Promise((r) => setTimeout(r, 350));
      const laterStatus = manager.supervisor.getAppStatus('cancel-backoff');
      expect(laterStatus.state).toBe('stopped');
      expect(laterStatus.restartCountInWindow).toBe(stoppedStatus.restartCountInWindow);
    } finally {
      if (prevTok === undefined) delete process.env.IMCODES_DAEMON_TOKEN;
      else process.env.IMCODES_DAEMON_TOKEN = prevTok;
      if (prevJwt === undefined) delete process.env.JWT_SIGNING_KEY;
      else process.env.JWT_SIGNING_KEY = prevJwt;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevSec === undefined) delete process.env.FOO_SECRET;
      else process.env.FOO_SECRET = prevSec;
    }
  });

  it('runs the starter template with SQLite WAL, CRUD, loopback CORS, SSE, and consistent live .tar.gz backup', async () => {
    manager = new MiniAppsRuntimeManager({
      startupTimeoutMs: 10_000,
      healthPollIntervalMs: 100,
      stopGraceMs: 1_000,
    });
    const rec = await manager.createApp({
      id: 'starter-demo',
      name: 'Starter Demo',
      description: 'Zero-dependency SQLite starter app',
      files: buildStarterTemplateFiles({
        appId: 'starter-demo',
        name: 'Starter Demo',
        description: 'Zero-dependency SQLite starter app',
      }),
      startImmediately: true,
    });

    const port = rec.runtime.port!;
    expect(rec.runtime.state).toBe('healthy');
    expect(rec.runtime.url).toBe(`http://127.0.0.1:${port}`);

    // Health, version, schema.
    const health = await httpRequest(port, '/api/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text)).toMatchObject({ ok: true, appId: 'starter-demo', storage: 'sqlite', port });

    const version = await httpRequest(port, '/api/version');
    expect(version.status).toBe(200);
    expect(JSON.parse(version.text)).toMatchObject({ appId: 'starter-demo', version: '1.0.0', storage: 'sqlite' });

    const schema = await httpRequest(port, '/api/schema');
    expect(schema.status).toBe(200);
    expect(JSON.parse(schema.text).resources.items).toBeDefined();

    // Dashboard HTML has no fake AI chat box.
    const htmlRes = await httpRequest(port, '/');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toContain('Starter Demo');
    expect(htmlRes.text).not.toMatch(/ask ai|chat with ai|ai prompt/i);

    // Loopback-only CORS enforcement (never `*`).
    const okCors = await httpRequest(port, '/api/items', {
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(okCors.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    expect(okCors.headers['access-control-allow-origin']).not.toBe('*');

    const badCorsPost = await httpRequest(port, '/api/items', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Blocked' }),
    });
    expect(badCorsPost.status).toBe(403);
    expect(badCorsPost.headers['access-control-allow-origin']).toBeUndefined();

    // Live SSE receives `items.changed` when a new item is created.
    const ssePromise = new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET' }, (res) => {
        let buf = '';
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('event: items.changed')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
        reject(err);
      });
      req.end();
      setTimeout(() => { req.destroy(); reject(new Error('SSE event timed out')); }, 5_000).unref?.();
    });

    await new Promise((r) => setTimeout(r, 150));

    // CRUD lifecycle.
    const createRes = await httpRequest(port, '/api/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'First Item', note: 'WAL backed note', status: 'in_progress' }),
    });
    expect(createRes.status).toBe(201);
    const createdItem = JSON.parse(createRes.text).item as { id: string; title: string; status: string };
    expect(createdItem.title).toBe('First Item');

    const sseBody = await ssePromise;
    expect(sseBody).toContain(': connected');
    expect(sseBody).toContain('event: items.changed');

    const createRes2 = await httpRequest(port, '/api/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Second Item', note: 'Keep for backup', status: 'done' }),
    });
    expect(createRes2.status).toBe(201);

    const updateRes = await httpRequest(port, `/api/items/${encodeURIComponent(createdItem.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'First Item Updated' }),
    });
    expect(updateRes.status).toBe(200);
    expect(JSON.parse(updateRes.text).item.title).toBe('First Item Updated');

    // Add decoy log file & symlink inside app dir; backup must exclude both while snapshotting live WAL SQLite DB.
    const appDir = manager.store.resolveSafeAppDir('starter-demo', { mustExist: true });
    writeFileSync(join(appDir, 'logs', 'debug.log'), 'excluded-log');
    symlinkSync(join(outsideDir, 'no-follow'), join(appDir, 'evil-link'));

    const backupPath = join(outsideDir, 'starter-demo.tar.gz');
    const liveBackup = await manager.exportBackup('starter-demo', backupPath);
    expect(liveBackup.sqliteSnapshots).toEqual(['data/app.sqlite']);
    expect(liveBackup.skippedSymlinks).toBe(1);
    expect(liveBackup.sizeBytes).toBeGreaterThan(0);

    const archived = parseUstarEntries(readFileSync(backupPath));
    expect(archived.has('app.json')).toBe(true);
    expect(archived.has('server.mjs')).toBe(true);
    expect(archived.has('static/index.html')).toBe(true);
    expect(archived.has('data/app.sqlite')).toBe(true);
    expect([...archived.keys()].some((k) => k.startsWith('logs/'))).toBe(false);
    expect(archived.has('evil-link')).toBe(false);
    expect(archived.has('data/app.sqlite-wal')).toBe(false);
    expect(archived.has('data/app.sqlite-shm')).toBe(false);

    // Verify restored SQLite DB integrity and committed rows.
    const restoredPath = join(outsideDir, 'restored.sqlite');
    writeFileSync(restoredPath, archived.get('data/app.sqlite')!);
    suppressSqliteExperimentalWarning();
    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    const restoredDb = new sqlite.DatabaseSync(restoredPath, { readOnly: true });
    try {
      const check = restoredDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      expect(check.integrity_check).toBe('ok');
      const rows = restoredDb.prepare('SELECT title, status FROM items ORDER BY title').all() as Array<{ title: string; status: string }>;
      expect(rows).toEqual([
        { title: 'First Item Updated', status: 'in_progress' },
        { title: 'Second Item', status: 'done' },
      ]);
    } finally {
      restoredDb.close();
    }

    // Delete & stop cleanly, then confirm post-stop backup is also readable.
    const delRes = await httpRequest(port, `/api/items/${encodeURIComponent(createdItem.id)}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const stopped = await manager.stopApp('starter-demo');
    expect(stopped.state).toBe('stopped');

    const postStopBackup = join(outsideDir, 'starter-demo-stopped.tar.gz');
    const stoppedBak = await manager.exportBackup('starter-demo', postStopBackup);
    expect(stoppedBak.sqliteSnapshots).toEqual(['data/app.sqlite']);
    const archivedStopped = parseUstarEntries(readFileSync(postStopBackup));
    const stoppedDbPath = join(outsideDir, 'restored-stopped.sqlite');
    writeFileSync(stoppedDbPath, archivedStopped.get('data/app.sqlite')!);
    const stoppedDb = new sqlite.DatabaseSync(stoppedDbPath, { readOnly: true });
    try {
      const check = stoppedDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      expect(check.integrity_check).toBe('ok');
      const rows = stoppedDb.prepare('SELECT title FROM items').all() as Array<{ title: string }>;
      expect(rows).toEqual([{ title: 'Second Item' }]);
    } finally {
      stoppedDb.close();
    }
  });

  it('kills hung apps on startup_timeout and resets failure counter after healthy uptime', async () => {
    manager = new MiniAppsRuntimeManager({
      startupTimeoutMs: 400,
      healthPollIntervalMs: 50,
      healthProbeTimeoutMs: 150,
      stopGraceMs: 250,
      restartBackoffStepsMs: [50, 100],
      maxRestartsInWindow: 4,
      restartWindowMs: 30_000,
      healthyResetMs: 200,
    });

    await manager.createApp({
      id: 'hang-app',
      name: 'Hang App',
      files: {
        'server.mjs': `setInterval(() => {}, 1000);\n`,
      },
    });
    await expect(manager.startApp('hang-app')).rejects.toMatchObject({ code: 'startup_timeout' });
    const hangStatus = manager.supervisor.getAppStatus('hang-app');
    expect(hangStatus.state).toBe('unhealthy');
    expect(hangStatus.pid).toBeNull();

    // Healthy reset check: app crashes once, then becomes healthy on retry and stays healthy > healthyResetMs.
    const flagFile = join(outsideDir, 'recovered.flag');
    const flakyServer = `
      import { existsSync, writeFileSync } from 'node:fs';
      import http from 'node:http';
      if (!existsSync(${JSON.stringify(flagFile)})) {
        writeFileSync(${JSON.stringify(flagFile)}, '1');
        process.exit(1);
      }
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      srv.listen(Number(process.env.PORT), '127.0.0.1');
      process.on('SIGTERM', () => srv.close(() => process.exit(0)));
    `;
    await manager.createApp({
      id: 'flaky-app',
      name: 'Flaky App',
      files: { 'server.mjs': flakyServer },
    });
    await expect(manager.startApp('flaky-app')).rejects.toMatchObject({ code: 'process_exited' });

    const deadline = Date.now() + 3_000;
    while (manager.supervisor.getAppStatus('flaky-app').state !== 'healthy' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(manager.supervisor.getAppStatus('flaky-app').state).toBe('healthy');
    expect(manager.supervisor.getAppStatus('flaky-app').restartCountInWindow).toBe(1);
    await new Promise((r) => setTimeout(r, 320));
    expect(manager.supervisor.getAppStatus('flaky-app').restartCountInWindow).toBe(0);
  });
});
