import {
  chmodSync,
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
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MINI_APP_AI_INTEGRATION_HINT,
  MiniAppError,
  type MiniAppPortChangeEvent,
} from '../../../shared/mini-apps.js';
import { probeMiniAppHealth } from '../../../src/daemon/mini-apps/health-probe.js';
import {
  MiniAppLogRotator,
  readMiniAppLogTail,
} from '../../../src/daemon/mini-apps/log-rotator.js';
import {
  MiniAppPortAllocator,
  MiniAppStore,
  MiniAppSupervisor,
  MiniAppsRuntimeManager,
  buildStarterTemplateFiles,
} from '../../../src/daemon/mini-apps/index.js';
import { probeLoopbackPortFree } from '../../../src/daemon/mini-apps/port-allocator.js';
import { buildMiniAppChildEnv } from '../../../src/daemon/mini-apps/supervisor.js';
import { suppressSqliteExperimentalWarning } from '../../../src/util/suppress-sqlite-warning.js';

const execFileP = promisify(execFile);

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

    const starterFiles = buildStarterTemplateFiles({ appId: 'starter-demo', name: 'Starter Demo' });
    expect(starterFiles['server.mjs']?.split('\n')[0]).toBe(`// ${MINI_APP_AI_INTEGRATION_HINT}`);

    const schema = await httpRequest(port, '/api/schema');
    expect(schema.status).toBe(200);
    const schemaJson = JSON.parse(schema.text);
    expect(schemaJson.resources.items).toBeDefined();
    expect(schemaJson.aiIntegration).toBe(MINI_APP_AI_INTEGRATION_HINT);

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

  it('closes Round 1 P0s: atomic port allocation, rollback, restart/stop/uninstall ordering, strict host/range, and hard deadlines', async () => {
    // P0-8: non-loopback hosts and out-of-range ports fail immediately at construction/call time.
    expect(() => new MiniAppsRuntimeManager({ host: '0.0.0.0' })).toThrow(MiniAppError);
    expect(() => new MiniAppsRuntimeManager({ minPort: 18399, maxPort: 18405 })).toThrow(MiniAppError);
    expect(() => new MiniAppsRuntimeManager({ minPort: 18995, maxPort: 19000 })).toThrow(MiniAppError);
    const dummyStore = new MiniAppStore();
    expect(() => new MiniAppPortAllocator({ store: dummyStore, host: '::' })).toThrow(MiniAppError);
    const dummyAlloc = new MiniAppPortAllocator({ store: dummyStore, minPort: 18990, maxPort: 18992 });
    expect(() => new MiniAppSupervisor({ store: dummyStore, portAllocator: dummyAlloc, host: '192.168.1.10' })).toThrow(MiniAppError);
    expect(() => buildMiniAppChildEnv({ appId: 'ab', appDir: '/x', dataDir: '/x/d', port: 18400, host: '0.0.0.0' })).toThrow(MiniAppError);
    expect((await probeMiniAppHealth(18400, '/api/health', { host: '0.0.0.0' })).ok).toBe(false);
    expect((await probeMiniAppHealth(18400, '/health check')).ok).toBe(false);

    // P0-1: concurrent creates in a 2-port range MUST get distinct ports, and 3rd fails port_exhausted.
    const portEvents: MiniAppPortChangeEvent[] = [];
    let pBase = -1;
    for (let cand = 18750; cand <= 18980; cand += 2) {
      const probes: net.Server[] = [];
      let ok = true;
      for (let off = 0; off < 2; off += 1) {
        try { probes.push((await reserveLoopbackPort(cand + off)).server); } catch { ok = false; break; }
      }
      for (const s of probes) await closeServer(s);
      if (ok) { pBase = cand; break; }
    }
    expect(pBase).toBeGreaterThanOrEqual(18400);

    manager = new MiniAppsRuntimeManager({
      minPort: pBase,
      maxPort: pBase + 1,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 50,
      stopGraceMs: 400,
      shutdownGraceMs: 400,
      onPortChanged: (ev) => portEvents.push(ev),
    });

    const [uno, dos] = await Promise.all([
      manager.createApp({ id: 'uno', name: 'Uno', port: pBase }),
      manager.createApp({ id: 'dos', name: 'Dos', port: pBase }),
    ]);
    expect(uno.manifest.port).not.toBe(dos.manifest.port);
    expect(new Set([uno.manifest.port, dos.manifest.port])).toEqual(new Set([pBase, pBase + 1]));
    // Bumped create emitted port-change exactly once.
    expect(portEvents).toHaveLength(1);
    expect(portEvents[0]).toMatchObject({ previousPort: pBase });

    await expect(manager.createApp({ id: 'tres', name: 'Tres' })).rejects.toMatchObject({ code: 'port_exhausted' });
    expect(existsSync(join(tempHome, 'apps', 'tres'))).toBe(false);

    // updateApp refuses duplicate reserved port.
    await expect(manager.updateApp('dos', { port: uno.manifest.port })).rejects.toMatchObject({ code: 'port_conflict' });
    expect((await manager.getApp('dos')).manifest.port).toBe(dos.manifest.port);

    // Second-write failure rollback: pick a distinct 3rd unreserved port and inject a
    // registry write failure during manager.updateApp; manifest, registry, and event count
    // MUST all stay at the original port.
    let pThird = -1;
    for (let cand = pBase + 2; cand <= 18995; cand += 1) {
      if (await probeLoopbackPortFree(cand)) { pThird = cand; break; }
    }
    expect(pThird).toBeGreaterThanOrEqual(18400);
    const origDosPort = dos.manifest.port!;
    const origWriteReg = (manager.store as unknown as { writeRegistryUnlocked: () => void }).writeRegistryUnlocked;
    const eventsBeforeFail = portEvents.length;
    (manager.store as unknown as { writeRegistryUnlocked: () => void }).writeRegistryUnlocked = () => {
      throw new Error('simulated registry write failure');
    };
    try {
      await expect(manager.updateApp('dos', { port: pThird })).rejects.toThrow('simulated registry write failure');
      expect((await manager.getApp('dos')).manifest.port).toBe(origDosPort);
      expect((await manager.store.readRegistry()).apps.dos?.port).toBe(origDosPort);
      expect(portEvents).toHaveLength(eventsBeforeFail);
    } finally {
      (manager.store as unknown as { writeRegistryUnlocked: () => void }).writeRegistryUnlocked = origWriteReg;
    }

    // P0-2: restartApp + stopApp issued together MUST end strictly stopped with port freed.
    await manager.startApp('uno');
    await Promise.all([manager.restartApp('uno'), manager.stopApp('uno')]);
    const afterRace = manager.supervisor.getAppStatus('uno');
    expect(afterRace.state).toBe('stopped');
    expect(afterRace.pid).toBeNull();
    expect(await probeLoopbackPortFree(uno.manifest.port!)).toBe(true);

    // P0-2b: concurrent uninstallApp + startApp serializes cleanly without leaving zombie process or dir.
    await Promise.allSettled([manager.uninstallApp('dos'), manager.startApp('dos')]);
    expect(existsSync(join(tempHome, 'apps', 'dos'))).toBe(false);
    expect(manager.supervisor.getAppStatus('dos').pid).toBeNull();
    expect(await probeLoopbackPortFree(dos.manifest.port!)).toBe(true);

    // P0-3: tampered manifest with unescaped healthPath fails cleanly without leaving child/starting state.
    const unoDir = manager.store.resolveSafeAppDir('uno', { mustExist: true });
    const unoManifestPath = join(unoDir, 'app.json');
    const unoManifest = JSON.parse(readFileSync(unoManifestPath, 'utf8'));
    writeFileSync(unoManifestPath, JSON.stringify({ ...unoManifest, healthPath: '/health check' }));
    await expect(manager.startApp('uno')).rejects.toBeInstanceOf(MiniAppError);
    writeFileSync(unoManifestPath, JSON.stringify(unoManifest));

    // P0-4a: trickling HTTP response MUST fail wall-clock deadline (timeoutMs=75).
    const trickleServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      let count = 0;
      const iv = setInterval(() => {
        count += 1;
        res.write(count === 1 ? '{"ok":' : count < 20 ? ' ' : 'true}');
        if (count >= 20) {
          clearInterval(iv);
          res.end();
        }
      }, 15);
      res.on('close', () => clearInterval(iv));
    });
    await new Promise<void>((resolve) => trickleServer.listen(0, '127.0.0.1', () => resolve()));
    activeServers.push(trickleServer);
    const tricklePort = (trickleServer.address() as net.AddressInfo).port;
    const t0 = Date.now();
    const trickleProbe = await probeMiniAppHealth(tricklePort, '/api/health', { timeoutMs: 75 });
    expect(trickleProbe.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(250);

    // P0-4b: stopAllApps cancels an active slow startup probe immediately without hanging.
    const slowMgr = new MiniAppsRuntimeManager({
      minPort: pBase,
      maxPort: pBase + 1,
      startupTimeoutMs: 15_000,
      healthPollIntervalMs: 100,
      healthProbeTimeoutMs: 2_000,
      shutdownGraceMs: 400,
    });
    const slowServerFile = `
      import http from 'node:http';
      const srv = http.createServer((_req, res) => {
        // Never reply to simulate a slow booting app.
        setTimeout(() => { try { res.end('{}'); } catch {} }, 10_000);
      });
      srv.listen(Number(process.env.PORT), '127.0.0.1');
      process.on('SIGTERM', () => srv.close(() => process.exit(0)));
    `;
    const slowApp = await slowMgr.createApp({
      id: 'slow-boot',
      name: 'Slow Boot',
      files: { 'server.mjs': slowServerFile },
    });
    const startPromise = slowMgr.startApp('slow-boot').catch((e) => e);
    await new Promise((r) => setTimeout(r, 150));
    const stopStart = Date.now();
    await slowMgr.stopAllApps();
    const stopElapsed = Date.now() - stopStart;
    await startPromise;
    expect(stopElapsed).toBeLessThan(3_000);
    expect(slowMgr.supervisor.getAppStatus('slow-boot').state).toBe('stopped');
    expect(slowMgr.supervisor.getAppStatus('slow-boot').pid).toBeNull();
    expect(await probeLoopbackPortFree(slowApp.manifest.port!)).toBe(true);

    // P0-7: backup rejects existing files, app files, registry, and symlinked parent dirs.
    const existingOut = join(outsideDir, 'existing.tar.gz');
    writeFileSync(existingOut, 'keep-me');
    await expect(manager.exportBackup('uno', existingOut)).rejects.toMatchObject({ code: 'backup_failed' });
    expect(readFileSync(existingOut, 'utf8')).toBe('keep-me');

    await expect(manager.exportBackup('uno', join(unoDir, 'app.json'))).rejects.toMatchObject({ code: 'backup_failed' });
    await expect(manager.exportBackup('uno', join(unoDir, 'new-archive.tar.gz'))).rejects.toMatchObject({ code: 'invalid_path' });
    await expect(manager.exportBackup('uno', join(tempHome, 'apps', 'registry.json'))).rejects.toMatchObject({ code: 'backup_failed' });

    const symParent = join(outsideDir, 'sym-to-app');
    symlinkSync(unoDir, symParent);
    await expect(manager.exportBackup('uno', join(symParent, 'escape.tar.gz'))).rejects.toMatchObject({ code: 'symlink_escape' });

    // AC6 atomic publish: simulated partial write error (EFBIG via ulimit -f 1 on POSIX)
    // must NOT leave a corrupt archive at destination, and same-path retry must succeed.
    if (process.platform !== 'win32') {
      const randomPayload = randomBytes(8192);
      const atomicAppDir = join(tempHome, 'apps', 'bak-atomic');
      mkdirSync(atomicAppDir, { recursive: true });
      writeFileSync(join(atomicAppDir, 'app.json'), JSON.stringify({
        manifestVersion: 1,
        id: 'bak-atomic',
        name: 'Atomic Backup',
        version: '1.0.0',
        description: '',
        entry: 'server.mjs',
        port: pBase,
        healthPath: '/api/health',
        schemaPath: '/api/schema',
        autoStart: false,
        env: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }));
      writeFileSync(join(atomicAppDir, 'server.mjs'), 'console.log("ok");\n');
      writeFileSync(join(atomicAppDir, 'big-sample.bin'), randomPayload);
      const retryDest = join(outsideDir, 'atomic-retry.tar.gz');
      const scriptPath = join(outsideDir, 'run-backup.mjs');
      const distBackupUrl = new URL('../../../dist/src/daemon/mini-apps/backup.js', import.meta.url).href;
      const distStoreUrl = new URL('../../../dist/src/daemon/mini-apps/store.js', import.meta.url).href;
      writeFileSync(scriptPath, `
        import { exportMiniAppBackup } from ${JSON.stringify(distBackupUrl)};
        import { MiniAppStore } from ${JSON.stringify(distStoreUrl)};
        process.on('SIGXFSZ', () => {});
        await exportMiniAppBackup({ store: new MiniAppStore(), appId: 'bak-atomic', outputPath: ${JSON.stringify(retryDest)} });
      `);
      let failed = false;
      let errText = '';
      try {
        await execFileP('bash', ['-c', 'ulimit -f 1 && exec "$1" "$2"', 'sh', process.execPath, scriptPath], {
          env: { ...process.env, IMCODES_HOME: tempHome },
          timeout: 5_000,
          windowsHide: true,
        });
      } catch (err) {
        failed = true;
        errText = String((err as { stderr?: string; message?: string }).stderr || '') + String((err as { message?: string }).message || '');
      }
      expect(failed).toBe(true);
      expect(errText).toContain('EFBIG');
      expect(existsSync(retryDest)).toBe(false);
      // Confirm no orphaned .tmp-bak-* files left behind either.
      expect(readdirSync(outsideDir).filter((f) => f.startsWith('.tmp-bak-'))).toEqual([]);

      // Retrying the exact same destination with normal limits MUST succeed with readable tar.gz.
      const retried = await manager.exportBackup('bak-atomic', retryDest);
      expect(retried.sizeBytes).toBeGreaterThan(8000);
      const entries = parseUstarEntries(readFileSync(retryDest));
      expect(entries.get('big-sample.bin')?.equals(randomPayload)).toBe(true);
    }
  });

  it('closes Round 1 P0s: symlinked apps root, corrupt SQLite fatal failure, and template internal symlink checks', async () => {
    // P0-6a: symlinked `<IMCODES_HOME>/apps` must be rejected BEFORE mkdir/chmod/realpath.
    const symHome = mkdtempSync(join(tmpdir(), 'imcodes-symroot-'));
    const targetOutside = mkdtempSync(join(tmpdir(), 'imcodes-symtarget-'));
    chmodSync(targetOutside, 0o755);
    const prevMode = statSync(targetOutside).mode & 0o777;
    symlinkSync(targetOutside, join(symHome, 'apps'));
    const savedHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = symHome;
    try {
      const symStore = new MiniAppStore();
      expect(() => symStore.ensureAppsRootReal()).toThrow(MiniAppError);
      expect(statSync(targetOutside).mode & 0o777).toBe(prevMode);
      expect(readdirSync(targetOutside)).toEqual([]);
    } finally {
      process.env.IMCODES_HOME = savedHome;
      rmSync(symHome, { recursive: true, force: true });
      rmSync(targetOutside, { recursive: true, force: true });
    }

    // P0-5a: on Node >= 22.5, a corrupt app.sqlite MUST fail fast (no silent fallback to JSON).
    const corruptAppDir = mkdtempSync(join(tmpdir(), 'imcodes-corrupt-db-'));
    try {
      const files = buildStarterTemplateFiles({ appId: 'corrupt-db', name: 'Corrupt DB' });
      for (const [rel, content] of Object.entries(files)) {
        const dest = join(corruptAppDir, rel);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, content);
      }
      mkdirSync(join(corruptAppDir, 'data'), { recursive: true });
      writeFileSync(join(corruptAppDir, 'data', 'app.sqlite'), 'this-is-not-a-valid-sqlite-database');
      let failed = false;
      try {
        await execFileP(process.execPath, [join(corruptAppDir, 'server.mjs')], {
          cwd: corruptAppDir,
          env: { ...process.env, PORT: '18987', HOST: '127.0.0.1' },
          timeout: 3_000,
          windowsHide: true,
        });
      } catch (err) {
        failed = true;
        expect(String((err as { stderr?: string }).stderr || '')).not.toContain('falling back to atomic JSON storage');
      }
      expect(failed).toBe(true);
      expect(existsSync(join(corruptAppDir, 'data', 'items.json'))).toBe(false);

      // P0-6b: symlinked data/app.sqlite escaping app dir MUST be rejected.
      const escapedDb = join(outsideDir, 'escaped.sqlite');
      writeFileSync(escapedDb, '');
      rmSync(join(corruptAppDir, 'data', 'app.sqlite'));
      symlinkSync(escapedDb, join(corruptAppDir, 'data', 'app.sqlite'));
      await expect(execFileP(process.execPath, [join(corruptAppDir, 'server.mjs')], {
        cwd: corruptAppDir,
        env: { ...process.env, PORT: '18986', HOST: '127.0.0.1' },
        timeout: 3_000,
        windowsHide: true,
      })).rejects.toThrow();

      // P0-6c: symlinked static/ escaping app dir MUST be rejected.
      rmSync(join(corruptAppDir, 'data', 'app.sqlite'));
      rmSync(join(corruptAppDir, 'static'), { recursive: true, force: true });
      symlinkSync(outsideDir, join(corruptAppDir, 'static'));
      await expect(execFileP(process.execPath, [join(corruptAppDir, 'server.mjs')], {
        cwd: corruptAppDir,
        env: { ...process.env, PORT: '18985', HOST: '127.0.0.1' },
        timeout: 3_000,
        windowsHide: true,
      })).rejects.toThrow();

      // P0-5b: simulated pre-22.5 Node without node:sqlite falls back to JSON cleanly,
      // and preserves corrupt items.json untouched without overwriting it.
      const jsonAppDir = mkdtempSync(join(tmpdir(), 'imcodes-json-fallback-'));
      try {
        for (const [rel, content] of Object.entries(files)) {
          const dest = join(jsonAppDir, rel);
          mkdirSync(join(dest, '..'), { recursive: true });
          writeFileSync(dest, content);
        }
        const patchedServer = readFileSync(join(jsonAppDir, 'server.mjs'), 'utf8')
          .replace("await import('node:sqlite')", "await Promise.reject(Object.assign(new Error('No such built-in module: node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' }))")
          .replace('function isNodeWithoutBuiltinSqlite() {', 'function isNodeWithoutBuiltinSqlite() { return true;');
        writeFileSync(join(jsonAppDir, 'server.mjs'), patchedServer);

        const { spawn } = await import('node:child_process');
        const jsonChild = spawn(process.execPath, [join(jsonAppDir, 'server.mjs')], {
          cwd: jsonAppDir,
          env: { ...process.env, PORT: '18984', HOST: '127.0.0.1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        try {
          const readyDeadline = Date.now() + 3_000;
          let healthOk = false;
          while (!healthOk && Date.now() < readyDeadline) {
            const p = await probeMiniAppHealth(18984, '/api/health', { timeoutMs: 250 });
            if (p.ok) {
              expect((p.body as { storage?: string }).storage).toBe('json');
              healthOk = true;
            } else {
              await new Promise((r) => setTimeout(r, 40));
            }
          }
          expect(healthOk).toBe(true);
          const created = await httpRequest(18984, '/api/items', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'JSON Fallback Item' }),
          });
          expect(created.status).toBe(201);
          expect(existsSync(join(jsonAppDir, 'data', 'items.json'))).toBe(true);

          // Corrupt items.json -> subsequent GET/POST MUST fail (500) and preserve exact bytes.
          writeFileSync(join(jsonAppDir, 'data', 'items.json'), '{corrupt-json');
          const badGet = await httpRequest(18984, '/api/items');
          expect(badGet.status).toBe(500);
          const badPost = await httpRequest(18984, '/api/items', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Must Not Overwrite' }),
          });
          expect(badPost.status).toBe(500);
          expect(readFileSync(join(jsonAppDir, 'data', 'items.json'), 'utf8')).toBe('{corrupt-json');
        } finally {
          jsonChild.kill('SIGTERM');
          await new Promise((r) => jsonChild.once('exit', () => r(undefined)));
        }
      } finally {
        rmSync(jsonAppDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(corruptAppDir, { recursive: true, force: true });
    }
  });
});
