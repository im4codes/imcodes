import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installLocalControlledNodeOnBind,
  resolveBindControlledNodeTarget,
  type BindControlledNodeCommandRunner,
} from '../../src/bind/bind-controlled-node.js';
import { bindFlow } from '../../src/bind/bind-flow.js';

const INSTALL_CODE = 'ABCDEFGHJKMN';
const SH_SCRIPT = '#!/bin/sh\n# IM.codes controlled-node installer.\nimcodes_install() { :; }\nimcodes_install\n';
const PS_SCRIPT = '# IM.codes controlled-node installer.\nfunction Invoke-ImcodesInstall { Write-Host "ok" }\nInvoke-ImcodesInstall\n';

function sha256Hex(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

async function makeTempDir(prefix = 'imcodes-bind-cn-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeMintAndScriptFetch(options: {
  scriptBody?: string | Buffer;
  expectedSha256?: string;
  installCommand?: string;
  ticketStatus?: number;
  ticketBody?: Record<string, unknown>;
  meStatus?: number;
  userId?: string;
  redirectedDownload?: boolean;
  downloadResponseUrl?: string;
  downloadStatus?: number;
} = {}) {
  const scriptBody = options.scriptBody ?? SH_SCRIPT;
  const scriptSha = options.expectedSha256 ?? sha256Hex(scriptBody);
  const installCommand = options.installCommand ?? `curl -fsSL https://app.example.test/i/${INSTALL_CODE} | sudo sh`;
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string; redirect?: RequestRedirect }> = [];

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    calls.push({
      url,
      method,
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
    });

    if (url.endsWith('/api/auth/user/me')) {
      const status = options.meStatus ?? 200;
      return new Response(
        status === 200 ? JSON.stringify({ id: options.userId ?? 'usr_owner_1' }) : JSON.stringify({ error: 'unauthorized' }),
        { status, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.endsWith('/api/enroll/v2/ticket')) {
      const status = options.ticketStatus ?? 200;
      const payload = options.ticketBody ?? {
        installCode: INSTALL_CODE,
        installCommand,
        installScriptSha256: scriptSha,
      };
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes(`/i/${INSTALL_CODE}`)) {
      const res = new Response(scriptBody, { status: options.downloadStatus ?? 200 });
      if (options.redirectedDownload) {
        Object.defineProperty(res, 'redirected', { value: true });
      }
      if (options.downloadResponseUrl) {
        Object.defineProperty(res, 'url', { value: options.downloadResponseUrl });
      }
      return res;
    }

    return new Response('not found', { status: 404 });
  });

  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls, scriptSha, installCommand };
}

describe('resolveBindControlledNodeTarget', () => {
  it('maps supported Linux, macOS, and Windows platforms to canonical edge targets', () => {
    expect(resolveBindControlledNodeTarget('linux', 'x64')).toEqual({ os: 'linux', arch: 'x64' });
    expect(resolveBindControlledNodeTarget('linux', 'arm64')).toEqual({ os: 'linux', arch: 'arm64' });
    expect(resolveBindControlledNodeTarget('darwin', 'arm64')).toEqual({ os: 'mac', arch: 'universal' });
    expect(resolveBindControlledNodeTarget('darwin', 'x64')).toEqual({ os: 'mac', arch: 'universal' });
    expect(resolveBindControlledNodeTarget('win32', 'x64')).toEqual({ os: 'win', arch: 'x64' });
  });

  it('returns null for unsupported platform or architecture pairs', () => {
    expect(resolveBindControlledNodeTarget('win32', 'arm64')).toBeNull();
    expect(resolveBindControlledNodeTarget('freebsd', 'x64')).toBeNull();
    expect(resolveBindControlledNodeTarget('linux', 'ia32')).toBeNull();
  });
});

describe('installLocalControlledNodeOnBind', () => {
  it('mints edge ticket linked to hostServerId, verifies SHA-256, executes installer, and cleans temp dir on Linux & macOS', async () => {
    for (const host of [
      { platform: 'linux' as const, arch: 'x64', expectedOs: 'linux', expectedArch: 'x64' },
      { platform: 'linux' as const, arch: 'arm64', expectedOs: 'linux', expectedArch: 'arm64' },
      { platform: 'darwin' as const, arch: 'arm64', expectedOs: 'mac', expectedArch: 'universal' },
    ]) {
      const tempRoot = await makeTempDir();
      const { fetchImpl, calls } = makeMintAndScriptFetch();
      const ran: Array<{ file: string; args: readonly string[]; extraEnv?: Record<string, string> }> = [];
      const runCommand: BindControlledNodeCommandRunner = async (file, args, opts) => {
        ran.push({ file, args, extraEnv: opts.extraEnv });
        expect(existsSync(args[args.length - 1]!)).toBe(true);
      };

      const outcome = await installLocalControlledNodeOnBind(
        {
          workerUrl: 'https://app.example.test',
          apiKey: 'secret-api-key-123',
          serverId: 'srv_host_1',
          isRebind: false,
        },
        {
          platform: host.platform,
          arch: host.arch,
          env: {},
          tempRoot,
          identityPaths: [join(tempRoot, 'missing-identity.json')],
          fetchImpl,
          runCommand,
          isRoot: () => false,
          isInteractiveTty: () => true,
          isScoped: () => false,
          log: () => {},
          warn: () => {},
        },
      );

      expect(outcome).toEqual({ status: 'installed', os: host.expectedOs, arch: host.expectedArch });
      expect(calls).toHaveLength(3);
      expect(calls[0]!.url).toBe('https://app.example.test/api/auth/user/me');
      expect(calls[0]!.headers.authorization).toBe('Bearer secret-api-key-123');
      expect(calls[0]!.redirect).toBe('error');

      expect(calls[1]!.url).toBe('https://app.example.test/api/enroll/v2/ticket');
      expect(calls[1]!.headers['x-imcodes-expected-user-id']).toBe('usr_owner_1');
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        version: 2,
        os: host.expectedOs,
        arch: host.expectedArch,
        abiProfile: 'edge',
        delivery: 'install_command',
        hostServerId: 'srv_host_1',
      });

      expect(calls[2]!.url).toBe(`https://app.example.test/i/${INSTALL_CODE}`);
      expect(calls[2]!.redirect).toBe('error');

      expect(ran).toHaveLength(1);
      expect(ran[0]!.file).toBe('/usr/bin/sudo');
      expect(ran[0]!.args[0]).toBe('/bin/sh');
      expect(readdirSync(tempRoot)).toEqual([]);
    }
  });

  it('forwards IMCODES_INSTALL_REMOTE_DESKTOP=1 on Linux when withRemoteDesktop is true across root, interactive sudo, and sudo -n', async () => {
    for (const mode of ['root', 'tty_sudo', 'nopass_sudo'] as const) {
      const tempRoot = await makeTempDir();
      const { fetchImpl } = makeMintAndScriptFetch();
      const ran: Array<{ file: string; args: readonly string[]; extraEnv?: Record<string, string> }> = [];
      const runCommand: BindControlledNodeCommandRunner = async (file, args, opts) => {
        ran.push({ file, args, extraEnv: opts.extraEnv });
      };

      const outcome = await installLocalControlledNodeOnBind(
        {
          workerUrl: 'http://127.0.0.1:8787',
          apiKey: 'api-key',
          serverId: 'srv_lin_rd',
          isRebind: false,
          withRemoteDesktop: true,
        },
        {
          platform: 'linux',
          arch: 'x64',
          env: {},
          tempRoot,
          identityPaths: [join(tempRoot, 'none.json')],
          fetchImpl,
          runCommand,
          isRoot: () => mode === 'root',
          isInteractiveTty: () => mode === 'tty_sudo',
          isScoped: () => false,
          log: () => {},
          warn: () => {},
        },
      );

      expect(outcome).toEqual({ status: 'installed', os: 'linux', arch: 'x64' });
      if (mode === 'root') {
        expect(ran[0]!.file).toBe('/bin/sh');
        expect(ran[0]!.extraEnv).toEqual({ IMCODES_INSTALL_REMOTE_DESKTOP: '1' });
      } else if (mode === 'tty_sudo') {
        expect(ran[0]!.file).toBe('/usr/bin/sudo');
        expect(ran[0]!.args.slice(0, 4)).toEqual([
          '/bin/sh',
          '-c',
          'IMCODES_INSTALL_REMOTE_DESKTOP=1 exec /bin/sh "$1"',
          '_',
        ]);
      } else {
        expect(ran[0]!.args).toEqual(['-n', 'true']);
        expect(ran[1]!.file).toBe('/usr/bin/sudo');
        expect(ran[1]!.args.slice(0, 5)).toEqual([
          '-n',
          '/bin/sh',
          '-c',
          'IMCODES_INSTALL_REMOTE_DESKTOP=1 exec /bin/sh "$1"',
          '_',
        ]);
      }
    }
  });

  it('installs Windows x64 via elevated PowerShell RunAs -Wait or direct admin PowerShell and cleans up temp dir', async () => {
    for (const isAdmin of [false, true]) {
      const tempRoot = await makeTempDir();
      const { fetchImpl } = makeMintAndScriptFetch({
        scriptBody: PS_SCRIPT,
        installCommand: `irm https://app.example.test/i/${INSTALL_CODE} | iex`,
      });
      const ran: Array<{ file: string; args: readonly string[]; extraEnv?: Record<string, string> }> = [];
      const outcome = await installLocalControlledNodeOnBind(
        {
          workerUrl: 'https://app.example.test',
          apiKey: 'win-api-key',
          serverId: 'srv_win_1',
          isRebind: false,
        },
        {
          platform: 'win32',
          arch: 'x64',
          env: { SystemRoot: 'C:\\Windows' },
          tempRoot,
          identityPaths: [join(tempRoot, 'none.json')],
          fetchImpl,
          runCommand: async (file, args, opts) => {
            ran.push({ file, args, extraEnv: opts.extraEnv });
          },
          isRoot: () => isAdmin,
          isInteractiveTty: () => true,
          isScoped: () => false,
          log: () => {},
          warn: () => {},
        },
      );

      expect(outcome).toEqual({ status: 'installed', os: 'win', arch: 'x64' });
      expect(ran).toHaveLength(1);
      expect(ran[0]!.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      if (isAdmin) {
        expect(ran[0]!.args).toEqual([
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          expect.stringMatching(/install\.ps1$/),
          '-ImcodesNonInteractive',
        ]);
      } else {
        expect(ran[0]!.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
        const decoded = Buffer.from(ran[0]!.args[3]!, 'base64').toString('utf16le');
        expect(decoded).toContain('-Verb RunAs -PassThru -Wait');
        expect(decoded).toContain('-ImcodesNonInteractive');
        expect(ran[0]!.extraEnv?.IMCODES_NODE_INSTALL_SCRIPT).toMatch(/install\.ps1$/);
      }
      expect(readdirSync(tempRoot)).toEqual([]);
    }
  });

  it('skips cleanly for scoped instances or --skip-controlled-node without touching system paths or network', async () => {
    const tempRoot = await makeTempDir();
    const identityPath = join(tempRoot, 'public-identity.json');
    await writeFile(identityPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://app.example.test' }));
    const { fetchImpl } = makeMintAndScriptFetch();
    const runCommand = vi.fn(async () => {});

    const scopedOutcome = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's', isRebind: false },
      {
        platform: 'linux',
        arch: 'x64',
        env: { IMCODES_HOME: join(tempRoot, 'scoped-home') },
        identityPaths: [identityPath],
        fetchImpl,
        runCommand,
        log: () => {},
        warn: () => {},
      },
    );
    expect(scopedOutcome).toEqual({ status: 'skipped', reason: 'scoped' });

    const optOutOutcome = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's', isRebind: false, skipControlledNode: true },
      {
        platform: 'linux',
        arch: 'x64',
        env: {},
        identityPaths: [identityPath],
        fetchImpl,
        runCommand,
        isScoped: () => false,
        log: () => {},
        warn: () => {},
      },
    );
    expect(optOutOutcome).toEqual({ status: 'skipped', reason: 'opt_out' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('skips re-install on non-forced rebind when valid public-identity matches server, but reinstalls on --force or mismatched server or symlink', async () => {
    const tempRoot = await makeTempDir();
    const identityPath = join(tempRoot, 'public-identity.json');
    await writeFile(identityPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://app.example.test' }));

    const { fetchImpl } = makeMintAndScriptFetch();
    const runCommand = vi.fn(async () => {});
    const commonDeps = {
      platform: 'linux' as const,
      arch: 'x64',
      env: {},
      tempRoot,
      identityPaths: [identityPath],
      fetchImpl,
      runCommand,
      isRoot: () => true,
      isInteractiveTty: () => false,
      isScoped: () => false,
      log: () => {},
      warn: () => {},
    };

    const idempotent = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's1', isRebind: true },
      commonDeps,
    );
    expect(idempotent).toEqual({ status: 'already_registered', nodeId: '1234567890' });
    expect(runCommand).not.toHaveBeenCalled();

    const forced = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's1', isRebind: true, force: true },
      commonDeps,
    );
    expect(forced).toEqual({ status: 'installed', os: 'linux', arch: 'x64' });
    expect(runCommand).toHaveBeenCalledTimes(1);

    // Symlinked identity must be ignored and re-installed cleanly.
    const targetFile = join(tempRoot, 'real.json');
    await writeFile(targetFile, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://app.example.test' }));
    const linkPath = join(tempRoot, 'link-identity.json');
    await symlink(targetFile, linkPath);
    const symlinked = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's1', isRebind: true },
      { ...commonDeps, identityPaths: [linkPath] },
    );
    expect(symlinked).toEqual({ status: 'installed', os: 'linux', arch: 'x64' });
  });

  it('rejects non-HTTPS non-loopback URLs, redirects, SHA-256 mismatches, oversized scripts, and bad envelopes without running commands', async () => {
    const tempRoot = await makeTempDir();
    const runCommand = vi.fn(async () => {});
    const warnings: string[] = [];
    const baseDeps = {
      platform: 'linux' as const,
      arch: 'x64',
      env: {},
      tempRoot,
      identityPaths: [join(tempRoot, 'none.json')],
      runCommand,
      isRoot: () => true,
      isInteractiveTty: () => false,
      isScoped: () => false,
      log: () => {},
      warn: (msg: string) => warnings.push(msg),
    };

    // 1. Non-HTTPS remote origin
    const remoteHttp = await installLocalControlledNodeOnBind(
      { workerUrl: 'http://app.example.test', apiKey: 'super-secret-key', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: makeMintAndScriptFetch().fetchImpl },
    );
    expect(remoteHttp).toEqual({ status: 'failed', reason: 'invalid_server_url_protocol' });

    // 2. SHA-256 mismatch
    const badSha = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'super-secret-key', serverId: 's1', isRebind: false },
      {
        ...baseDeps,
        fetchImpl: makeMintAndScriptFetch({ expectedSha256: '0'.repeat(64) }).fetchImpl,
      },
    );
    expect(badSha.status).toBe('failed');
    expect(badSha).toMatchObject({ reason: 'script_sha256_mismatch' });

    // 3. Redirected download response
    const redirected = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'super-secret-key', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: makeMintAndScriptFetch({ redirectedDownload: true }).fetchImpl },
    );
    expect(redirected).toMatchObject({ status: 'failed', reason: 'script_download_failed' });

    // 4. Oversized script (>256 KiB)
    const oversizedBody = '#!/bin/sh\n' + 'x'.repeat(256 * 1024 + 1);
    const oversized = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'super-secret-key', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: makeMintAndScriptFetch({ scriptBody: oversizedBody }).fetchImpl },
    );
    expect(oversized).toMatchObject({ status: 'failed', reason: 'invalid_script_size' });

    // 5. Invalid script envelope
    const badEnv = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'super-secret-key', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: makeMintAndScriptFetch({ scriptBody: '<html>error</html>' }).fetchImpl },
    );
    expect(badEnv).toMatchObject({ status: 'failed', reason: 'invalid_script_envelope' });

    expect(runCommand).not.toHaveBeenCalled();
    expect(warnings.join('\n')).not.toContain('super-secret-key');
  });

  it('gracefully warns with manual fallback when elevation is declined or executable is not built, without failing bindFlow', async () => {
    const tempRoot = await makeTempDir();
    const warnings: string[] = [];

    // UAC declined on Windows
    const declined = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 's1', isRebind: false },
      {
        platform: 'win32',
        arch: 'x64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: makeMintAndScriptFetch({
          scriptBody: PS_SCRIPT,
          installCommand: `irm https://app.example.test/i/${INSTALL_CODE} | iex`,
        }).fetchImpl,
        runCommand: async () => {
          throw new Error('The operation was canceled by the user (1223)');
        },
        isRoot: () => false,
        isInteractiveTty: () => true,
        isScoped: () => false,
        log: () => {},
        warn: (msg) => warnings.push(msg),
      },
    );
    expect(declined).toEqual({
      status: 'failed',
      reason: 'elevation_declined',
      installCommand: `irm https://app.example.test/i/${INSTALL_CODE} | iex`,
    });
    expect(warnings.join('\n')).toContain(`irm https://app.example.test/i/${INSTALL_CODE} | iex`);

    // 503 executable_not_built from server
    const notBuilt = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 's1', isRebind: false },
      {
        platform: 'linux',
        arch: 'x64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: makeMintAndScriptFetch({
          ticketStatus: 503,
          ticketBody: { error: 'executable_not_built' },
        }).fetchImpl,
        runCommand: vi.fn(async () => {}),
        isScoped: () => false,
        log: () => {},
        warn: (msg) => warnings.push(msg),
      },
    );
    expect(notBuilt).toEqual({ status: 'failed', reason: 'executable_not_built' });
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('skips controlled-node setup cleanly during scoped bindFlow rebind without hitting /api/enroll/v2/ticket', async () => {
    const tempHome = await makeTempDir('imcodes-scoped-bind-');
    const prevHome = process.env.IMCODES_HOME;
    const prevDefaultHome = process.env.IMCODES_DEFAULT_HOME;
    process.env.IMCODES_HOME = tempHome;
    process.env.IMCODES_DEFAULT_HOME = join(tempHome, 'different-default');
    cleanup.push(async () => {
      if (prevHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevHome;
      if (prevDefaultHome === undefined) delete process.env.IMCODES_DEFAULT_HOME;
      else process.env.IMCODES_DEFAULT_HOME = prevDefaultHome;
    });

    await mkdir(tempHome, { recursive: true });
    await writeFile(
      join(tempHome, 'server.json'),
      JSON.stringify({
        serverId: 'srv_scoped_1',
        token: 'tok_old',
        workerUrl: 'https://app.example.test',
        serverName: 'scoped-dev',
        boundAt: Date.now(),
      }),
    );

    const fetchUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      fetchUrls.push(url);
      if (url.endsWith('/api/bind/verify')) return new Response('{}', { status: 200 });
      if (url.endsWith('/api/bind/rebind')) return new Response(JSON.stringify({ token: 'tok_new' }), { status: 200 });
      return new Response('{}', { status: 500 });
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await bindFlow('https://app.example.test/bind/my-api-key', 'scoped-dev');

    expect(fetchUrls).toEqual([
      'https://app.example.test/api/bind/verify',
      'https://app.example.test/api/bind/rebind',
    ]);
    expect(fetchUrls.some((u) => u.includes('/api/enroll/v2/ticket') || u.includes('/api/auth/user/me'))).toBe(false);
  });
});
