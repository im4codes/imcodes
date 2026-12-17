import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rawTextImportsPlugin } from '../../scripts/esbuild-raw-text-plugin.mjs';
import {
  buildBundledImcodesPosixShWrapper,
  buildBundledImcodesWindowsCmdWrapper,
} from '../../scripts/daemon-runtime-artifacts.mjs';
import {
  BindCoordinator,
  COOKIE_CSRF,
  COOKIE_SESSION,
  type CookieLike,
  type CookiesChangeEventLike,
} from '../../apps/pc-app/src/bind.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStaticCookies(origin: string): CookiesChangeEventLike {
  const emitter = new EventEmitter();
  const list: CookieLike[] = [
    { name: COOKIE_SESSION, value: 'e2e-jwt' },
    { name: COOKIE_CSRF, value: 'e2e-csrf' },
  ];
  return {
    on: (ev, listener) => emitter.on(ev, listener),
    get: async (filter) => {
      if (!filter.url.startsWith(origin)) return [];
      return list.filter((c) => c.name === filter.name);
    },
  };
}

describe('PC App real bundled daemon-runtime bind e2e (no global imcodes on PATH)', () => {
  it('completes initial bind and re-bind via real bundled src/cli.ts, writes scoped server.json, skips controlled-node/system service, and forwards top-level bind --help', async () => {
    const work = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-bind-e2e-'));
    tempDirs.push(work);

    const resourcesDir = join(work, 'resources');
    const runtimeDir = join(resourcesDir, 'daemon-runtime');
    const binDir = join(runtimeDir, 'bin');
    const entryDir = join(runtimeDir, 'package', 'dist', 'src');
    const cleanBinDir = join(work, 'clean-path-bin');
    const fakeHome = join(work, 'home');
    const scopedImcodesHome = join(work, 'scoped-home', '.imcodes');

    mkdirSync(binDir, { recursive: true });
    mkdirSync(entryDir, { recursive: true });
    mkdirSync(cleanBinDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(scopedImcodesHome, { recursive: true });

    // Only provide a stub tmux on PATH (zero global imcodes anywhere in PATH).
    writeFileSync(join(cleanBinDir, 'tmux'), '#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux 3.4"; exit 0; fi\nexit 0\n', {
      mode: 0o755,
    });
    symlinkSync(process.execPath, join(binDir, 'node'));
    writeFileSync(join(binDir, 'imcodes'), buildBundledImcodesPosixShWrapper(), { mode: 0o755 });
    writeFileSync(join(binDir, 'imcodes.cmd'), buildBundledImcodesWindowsCmdWrapper(), 'utf8');

    // Build the real CLI entrypoint (src/index.ts -> runCli -> src/cli.ts -> src/bind/bind-flow.ts)
    // as ESM with external node_modules + top-level node entrypoint (src/node/index.ts).
    symlinkSync(join(process.cwd(), 'node_modules'), join(runtimeDir, 'package', 'node_modules'));
    const cliOut = join(entryDir, 'index.js');
    await build({
      entryPoints: ['src/index.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile: cliOut,
      logLevel: 'silent',
      plugins: [rawTextImportsPlugin],
      banner: {
        js: "import { createRequire as __imcodesCreateRequire } from 'node:module'; const require = __imcodesCreateRequire(import.meta.url);",
      },
    });
    writeFileSync(join(runtimeDir, 'package', 'package.json'), '{"name":"imcodes","version":"0.1.0","type":"module"}\n');

    const topNodeBundle = join(resourcesDir, 'imcodes.cjs');
    await build({
      entryPoints: ['src/node/index.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: topNodeBundle,
      external: ['bufferutil', 'utf8-validate'],
      logLevel: 'silent',
      plugins: [rawTextImportsPlugin],
      define: {
        'process.env.WS_NO_BUFFER_UTIL': '"1"',
        'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
      },
    });

    const topHelp = spawnSync(process.execPath, [topNodeBundle, 'bind', '--help'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        HOME: fakeHome,
        IMCODES_HOME: scopedImcodesHome,
        PATH: cleanBinDir,
      },
    });
    expect(topHelp.status, topHelp.stderr).toBe(0);
    expect(topHelp.stdout).toContain('Bind this machine to IM.codes');
    expect(topHelp.stdout).toContain('--skip-controlled-node');

    // Start local HTTP mock bind server matching PC App key mint + CLI /api/bind/{direct,verify,rebind}.
    const requests: Array<{ method: string; url: string; auth?: string; body: Record<string, unknown> }> = [];
    let keyCounter = 0;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
        body,
      });

      if (req.method === 'POST' && req.url === '/api/auth/user/me/keys') {
        keyCounter += 1;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: `key_e2e_${keyCounter}`, apiKey: `deck_e2e_${keyCounter}` }));
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/api/auth/user/me/keys/')) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url === '/api/bind/direct') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ serverId: 'srv_e2e_1', token: 'tok_e2e_1' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/bind/verify') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/bind/rebind') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'tok_e2e_2' }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
    const origin = `http://127.0.0.1:${addr.port}`;

    let currentHost = 'pc-e2e-initial';
    let stateChanges = 0;
    const notifications: Array<{ title: string; body: string }> = [];
    const coord = new BindCoordinator({
      platform: process.platform === 'win32' ? 'linux' : process.platform,
      resourcesPath: resourcesDir,
      imcodesHome: scopedImcodesHome,
      hostname: () => currentHost,
      env: {
        HOME: fakeHome,
        IMCODES_HOME: scopedImcodesHome,
        PATH: cleanBinDir,
      },
      getCurrentTrustedOrigin: () => origin,
      onDidNavigateTrustedOrigin: () => () => {},
      onStateChanged: () => {
        stateChanges += 1;
      },
      showMessageBox: async (opts) => {
        // Return index 1 ("Replace") if confirm prompt appears; fail loudly on unexpected error modal.
        if (opts.type === 'error' || opts.type === 'warning') {
          throw new Error(`Unexpected bind failure dialog: ${opts.title}: ${opts.detail ?? opts.message}`);
        }
        return { response: 1 };
      },
      showNotification: (n) => {
        notifications.push(n);
      },
      probeSystemTmux: () => true,
    });

    const cookies = createStaticCookies(origin);

    // 1. Initial bind with NO global imcodes on PATH
    const initial = await coord.maybeBind(origin, cookies);
    expect(initial).toEqual({ status: 'bound' });

    const serverJsonPath = join(scopedImcodesHome, 'server.json');
    expect(existsSync(serverJsonPath)).toBe(true);
    const firstCreds = JSON.parse(readFileSync(serverJsonPath, 'utf8')) as Record<string, unknown>;
    expect(firstCreds).toMatchObject({
      serverId: 'srv_e2e_1',
      token: 'tok_e2e_1',
      workerUrl: origin,
      serverName: 'pc-e2e-initial',
    });

    // 2. Re-bind updates server.json cleanly with new token & serverName
    currentHost = 'pc-e2e-rebound';
    const rebind = await coord.triggerManualBind(cookies);
    expect(rebind).toEqual({ status: 'bound' });
    const secondCreds = JSON.parse(readFileSync(serverJsonPath, 'utf8')) as Record<string, unknown>;
    expect(secondCreds).toMatchObject({
      serverId: 'srv_e2e_1',
      token: 'tok_e2e_2',
      workerUrl: origin,
      serverName: 'pc-e2e-rebound',
    });

    expect(stateChanges).toBe(2);
    expect(notifications).toHaveLength(2);
    expect(requests.some((r) => r.url === '/api/bind/direct' && r.auth === 'Bearer deck_e2e_1')).toBe(true);
    expect(requests.some((r) => r.url === '/api/bind/verify')).toBe(true);
    expect(requests.some((r) => r.url === '/api/bind/rebind' && r.auth === 'Bearer deck_e2e_2')).toBe(true);
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/auth/user/me/keys/key_e2e_1')).toBe(true);
    await vi.waitFor(() => {
      expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/auth/user/me/keys/key_e2e_2')).toBe(true);
    });
  }, 30_000);
});
