import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installLocalControlledNodeOnBind,
  resolveBindControlledNodeTarget,
  runBindControlledNodeScript,
  type BindControlledNodeCommandRunner,
} from '../../src/bind/bind-controlled-node.js';
import { triggerStandaloneControlledNodePostInstallOnboarding } from '../../src/node/macos-privacy-settings.js';
import { bindFlow } from '../../src/bind/bind-flow.js';
import { renderControlledNodeInstallScript } from '../../server/src/services/controlled-node-install-command.js';

const INSTALL_CODE = 'ABCDEFGHJKMN';
const SH_SCRIPT = '#!/bin/sh\n# IM.codes controlled-node installer.\nimcodes_install() { :; }\nimcodes_install\n';
const PS_SCRIPT = '# IM.codes controlled-node installer.\nfunction Invoke-ImcodesInstall { Write-Host "ok" }\nInvoke-ImcodesInstall\n';
const LINUX_RD_CAPS = [
  'remote.desktop.session.v3',
  'remote.desktop.platform.linux.v1',
  'remote.desktop.capture.linux.x11.v1',
  'remote.desktop.encoder.h264.v1',
  'remote.desktop.disclosure.local.v1',
  'remote.desktop.input.v1',
];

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
  onTicket?: (body: Record<string, unknown>, callNumber: number) => { status: number; body?: Record<string, unknown> } | undefined;
  meStatus?: number;
  userId?: string;
  machinesStatus?: number;
  machines?: Array<Record<string, unknown>>;
  hostLinkStatus?: number;
  hostLinkBody?: Record<string, unknown>;
  rdWorkerStatus?: number;
  rdWorkerBody?: Record<string, unknown>;
  upgradeStatus?: number;
  upgradeBody?: Record<string, unknown>;
  redirectedDownload?: boolean;
  downloadResponseUrl?: string;
  downloadStatus?: number;
} = {}) {
  const scriptBody = options.scriptBody ?? SH_SCRIPT;
  const scriptSha = options.expectedSha256 ?? sha256Hex(scriptBody);
  const installCommand = options.installCommand ?? `curl -fsSL https://app.example.test/i/${INSTALL_CODE} | sudo sh`;
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string; redirect?: RequestRedirect }> = [];
  let ticketCallCount = 0;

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

    if (url.endsWith('/api/machines')) {
      const status = options.machinesStatus ?? 200;
      return new Response(
        status === 200
          ? JSON.stringify({ machines: options.machines ?? [] })
          : JSON.stringify({ error: 'machines_error' }),
        { status, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.includes('/api/machines/host-link')) {
      const status = options.hostLinkStatus ?? 200;
      const body = options.hostLinkBody ?? (status < 300 ? { ok: true } : { error: 'host_link_error' });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith('/remote-desktop-worker')) {
      const status = options.rdWorkerStatus ?? 202;
      const body = options.rdWorkerBody ?? (status < 300 ? { ok: true } : { error: 'node_offline' });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith('/upgrade')) {
      const status = options.upgradeStatus ?? 200;
      const body = options.upgradeBody ?? { ok: true };
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.endsWith('/api/enroll/v2/ticket')) {
      ticketCallCount += 1;
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      const custom = options.onTicket?.(parsedBody, ticketCallCount);
      const status = custom?.status ?? options.ticketStatus ?? 200;
      const payload = custom?.body ?? options.ticketBody ?? {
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
    expect(resolveBindControlledNodeTarget('linux', 'arm')).toEqual({ os: 'linux', arch: 'armv7' });
    expect(resolveBindControlledNodeTarget('linux', 'armv7')).toEqual({ os: 'linux', arch: 'armv7' });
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
      const { fetchImpl, calls } = makeMintAndScriptFetch();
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
      const ticketCall = calls.find((c) => c.url.endsWith('/api/enroll/v2/ticket'));
      expect(JSON.parse(ticketCall!.body!)).toMatchObject({
        os: 'linux',
        arch: 'x64',
        withRemoteDesktop: true,
      });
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

  it('hides PowerShell windows during non-interactive Windows controlled-node installs (admin and RunAs)', async () => {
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
          serverId: 'srv_win_hidden',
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
          isInteractiveTty: () => false,
          isScoped: () => false,
          log: () => {},
          warn: () => {},
        },
      );

      expect(outcome).toEqual({ status: 'installed', os: 'win', arch: 'x64' });
      expect(ran).toHaveLength(1);
      if (isAdmin) {
        expect(ran[0]!.args).toEqual([
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          expect.stringMatching(/install\.ps1$/),
          '-ImcodesNonInteractive',
        ]);
      } else {
        expect(ran[0]!.args.slice(0, 5)).toEqual([
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
        ]);
        const decoded = Buffer.from(ran[0]!.args[5]!, 'base64').toString('utf16le');
        expect(decoded).toContain('-NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass');
        expect(decoded).toContain('-Verb RunAs -WindowStyle Hidden -PassThru -Wait');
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

  it('verifies ownership, hostServerId linkage, and requested capabilities via /api/machines before idempotent skip', async () => {
    const tempRoot = await makeTempDir();
    const identityPath = join(tempRoot, 'public-identity.json');
    await writeFile(identityPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://app.example.test' }));
    const warnings: string[] = [];

    const makeDeps = (
      machinesOpts: {
        machines?: Array<Record<string, unknown>>;
        machinesStatus?: number;
        hostLinkStatus?: number;
        hostLinkBody?: Record<string, unknown>;
        rdWorkerStatus?: number;
        rdWorkerBody?: Record<string, unknown>;
        upgradeStatus?: number;
      } = {},
      runCommand = vi.fn(async () => {}),
    ) => {
      const mock = makeMintAndScriptFetch(machinesOpts);
      return {
        calls: mock.calls,
        deps: {
          platform: 'linux' as const,
          arch: 'x64',
          env: {},
          tempRoot,
          identityPaths: [identityPath],
          fetchImpl: mock.fetchImpl,
          runCommand,
          isRoot: () => true,
          isInteractiveTty: () => false,
          isScoped: () => false,
          log: () => {},
          warn: (msg: string) => warnings.push(msg),
        },
      };
    };

    // 1. Owned, hostServerId matches target daemon, headless Linux without --with-remote-desktop -> skips as already_registered
    const run1 = vi.fn(async () => {});
    const ctx1 = makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_host_1', accessRole: 'owner', capabilities: [] }] }, run1);
    const linkedOk = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      ctx1.deps,
    );
    expect(linkedOk).toEqual({ status: 'already_registered', nodeId: '1234567890' });
    expect(run1).not.toHaveBeenCalled();

    // 2. Owned and linked to srv_host_1, headless Linux when --with-remote-desktop requested (!force) -> preserves nodeId via /remote-desktop-worker (no /enroll/v2/ticket!)
    const run2 = vi.fn(async () => {});
    const ctx2 = makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_host_1', accessRole: 'owner', capabilities: [] }] }, run2);
    const headlessUpgrade = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true, withRemoteDesktop: true },
      ctx2.deps,
    );
    expect(headlessUpgrade).toEqual({ status: 'updated_existing', nodeId: '1234567890' });
    expect(run2).not.toHaveBeenCalled();
    expect(ctx2.calls.some((c) => c.url.endsWith('/api/enroll/v2/ticket'))).toBe(false);
    expect(ctx2.calls.some((c) => c.url === 'https://app.example.test/api/machines/ctrl_srv_1/remote-desktop-worker' && c.method === 'POST')).toBe(true);

    // 3. Linked + Linux RD capability already present + --with-remote-desktop -> skips as already_registered
    const run3 = vi.fn(async () => {});
    const ctx3 = makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_host_1', accessRole: 'owner', capabilities: LINUX_RD_CAPS }] }, run3);
    const rdAlreadyPresent = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true, withRemoteDesktop: true },
      ctx3.deps,
    );
    expect(rdAlreadyPresent).toEqual({ status: 'already_registered', nodeId: '1234567890' });
    expect(run3).not.toHaveBeenCalled();

    // 4. Same server, standalone unlinked owned node (no hostServerId, !force) -> preserves nodeId via POST /api/machines/host-link (no /enroll/v2/ticket, no replacement node!)
    const run4 = vi.fn(async () => {});
    const ctx4 = makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', accessRole: 'owner', capabilities: [] }] }, run4);
    const unlinkedNode = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      ctx4.deps,
    );
    expect(unlinkedNode).toEqual({ status: 'linked_existing', nodeId: '1234567890' });
    expect(run4).not.toHaveBeenCalled();
    expect(ctx4.calls.some((c) => c.url.endsWith('/api/enroll/v2/ticket'))).toBe(false);
    const hostLinkCall = ctx4.calls.find((c) => c.url === 'https://app.example.test/api/machines/host-link?serverId=ctrl_srv_1');
    expect(hostLinkCall).toBeTruthy();
    expect(JSON.parse(hostLinkCall!.body!)).toEqual({ hostServerId: 'srv_host_1' });

    // 4b. Unlinked standalone headless Linux node + --with-remote-desktop -> links host AND enables RD in-place preserving nodeId
    const run4b = vi.fn(async () => {});
    const ctx4b = makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', accessRole: 'owner', capabilities: [] }] }, run4b);
    const linkedAndRd = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: false, withRemoteDesktop: true },
      ctx4b.deps,
    );
    expect(linkedAndRd).toEqual({ status: 'updated_existing', nodeId: '1234567890' });
    expect(run4b).not.toHaveBeenCalled();
    expect(ctx4b.calls.map((c) => c.url)).toEqual([
      'https://app.example.test/api/auth/user/me',
      'https://app.example.test/api/machines',
      'https://app.example.test/api/machines/host-link?serverId=ctrl_srv_1',
      'https://app.example.test/api/machines/ctrl_srv_1/remote-desktop-worker',
    ]);

    // 4c. Headless node needs update before RD (409 node_update_pending) -> triggers /upgrade preserving identity, returns non-fatal failed
    const run4c = vi.fn(async () => {});
    const ctx4c = makeDeps({
      machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_host_1', accessRole: 'owner', capabilities: [] }],
      rdWorkerStatus: 409,
      rdWorkerBody: { error: 'node_update_pending' },
    }, run4c);
    const upgradePending = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: false, withRemoteDesktop: true },
      ctx4c.deps,
    );
    expect(upgradePending).toEqual({ status: 'failed', reason: 'node_update_pending' });
    expect(ctx4c.calls.some((c) => c.url === 'https://app.example.test/api/machines/ctrl_srv_1/upgrade' && c.method === 'POST')).toBe(true);
    expect(ctx4c.calls.some((c) => c.url.endsWith('/api/enroll/v2/ticket'))).toBe(false);

    // 4d. Offline node when RD needed (503 node_offline) -> warns non-fatally, never replaces nodeId
    const run4d = vi.fn(async () => {});
    const ctx4d = makeDeps({
      machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_host_1', accessRole: 'owner', capabilities: [] }],
      rdWorkerStatus: 503,
      rdWorkerBody: { error: 'node_offline' },
    }, run4d);
    const rdOffline = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: false, withRemoteDesktop: true },
      ctx4d.deps,
    );
    expect(rdOffline).toEqual({ status: 'failed', reason: 'node_offline' });
    expect(ctx4d.calls.some((c) => c.url.endsWith('/api/enroll/v2/ticket'))).toBe(false);

    // 5. Same server, node missing from this account's /api/machines (belongs to another account) -> warns safely, never overwrites or claims linked
    const run5 = vi.fn(async () => {});
    const foreignNode = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      makeDeps({ machines: [] }, run5).deps,
    );
    expect(foreignNode).toEqual({ status: 'failed', reason: 'node_not_owned_or_missing' });
    expect(run5).not.toHaveBeenCalled();

    // 6. Same server, shared non-owner access -> ownership_conflict, never overwrites or claims linked
    const run6 = vi.fn(async () => {});
    const sharedNode = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_other', accessRole: 'operator', capabilities: [] }] }, run6).deps,
    );
    expect(sharedNode).toEqual({ status: 'failed', reason: 'ownership_conflict' });
    expect(run6).not.toHaveBeenCalled();

    // 7. Same server, owned by user, linked to DIFFERENT daemon: !force warns without overwriting, --force explicitly re-installs/re-links
    const run7 = vi.fn(async () => {});
    const differentHost = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_other', accessRole: 'owner', capabilities: [] }] }, run7).deps,
    );
    expect(differentHost).toEqual({ status: 'failed', reason: 'host_server_mismatch' });
    expect(run7).not.toHaveBeenCalled();

    const run8 = vi.fn(async () => {});
    const forcedRelink = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true, force: true },
      makeDeps({ machines: [{ serverId: 'ctrl_srv_1', nodeId: '1234567890', hostServerId: 'srv_other', accessRole: 'owner', capabilities: [] }] }, run8).deps,
    );
    expect(forcedRelink).toEqual({ status: 'installed', os: 'linux', arch: 'x64' });
    expect(run8).toHaveBeenCalledTimes(1);

    // 8. /api/machines HTTP error -> cannot confirm association, warns accurately
    const run9 = vi.fn(async () => {});
    const machinesErr = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      makeDeps({ machinesStatus: 503 }, run9).deps,
    );
    expect(machinesErr).toEqual({ status: 'failed', reason: 'machines_http_503' });
    expect(run9).not.toHaveBeenCalled();

    // 9. Symlinked identity is ignored safely
    const targetFile = join(tempRoot, 'real.json');
    await writeFile(targetFile, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://app.example.test' }));
    const linkPath = join(tempRoot, 'link-identity.json');
    await symlink(targetFile, linkPath);
    const run10 = vi.fn(async () => {});
    const symlinked = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 'srv_host_1', isRebind: true },
      { ...makeDeps({}, run10).deps, identityPaths: [linkPath] },
    );
    expect(symlinked).toEqual({ status: 'installed', os: 'linux', arch: 'x64' });
    expect(run10).toHaveBeenCalledTimes(1);
    expect(warnings.some((w) => w.includes('not owned by this account'))).toBe(true);
  });

  it('cancels streaming download immediately past 256 KiB and enforces deadline across delayed body chunks', async () => {
    const tempRoot = await makeTempDir();
    const runCommand = vi.fn(async () => {});
    const baseDeps = {
      platform: 'linux' as const,
      arch: 'x64',
      env: {},
      tempRoot,
      identityPaths: [join(tempRoot, 'none.json')],
      httpTimeoutMs: 40,
      runCommand,
      isRoot: () => true,
      isInteractiveTty: () => false,
      isScoped: () => false,
      log: () => {},
      warn: () => {},
    };

    // 1. Streaming chunk overflow cancels reader before reading remaining chunks
    let pulls = 0;
    let cancelled = false;
    const scriptSha = sha256Hex('#!/bin/sh\n');
    const streamingOverflowFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'u1' }), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        return new Response(JSON.stringify({ installCode: INSTALL_CODE, installScriptSha256: scriptSha }), { status: 200 });
      }
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(Buffer.from('#!/bin/sh\n' + 'a'.repeat(200 * 1024)));
            } else if (pulls === 2) {
              controller.enqueue(Buffer.from('b'.repeat(100 * 1024)));
            } else {
              controller.enqueue(Buffer.from('should-never-reach'));
              controller.close();
            }
          },
          cancel() {
            cancelled = true;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      );
      return new Response(stream, { status: 200 });
    });

    const overflowRes = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: streamingOverflowFetch as unknown as typeof fetch },
    );
    expect(overflowRes).toMatchObject({ status: 'failed', reason: 'invalid_script_size' });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(2);

    // 2. Slow/hung body after immediate 200 headers aborts at httpTimeoutMs (40ms)
    let slowCancelled = false;
    const slowBodyFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'u1' }), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        return new Response(JSON.stringify({ installCode: INSTALL_CODE, installScriptSha256: scriptSha }), { status: 200 });
      }
      const hungStream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {
            // Never resolves — must abort via end-to-end deadline covering body consumption.
          });
        },
        cancel() {
          slowCancelled = true;
        },
      });
      return new Response(hungStream, { status: 200 });
    });

    const startedAt = Date.now();
    const timeoutRes = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: slowBodyFetch as unknown as typeof fetch },
    );
    expect(timeoutRes).toMatchObject({ status: 'failed', reason: 'script_download_timeout' });
    expect(slowCancelled).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1500);

    // 3. Slow /api/auth/user/me body also aborts cleanly within httpTimeoutMs
    const slowMeFetch = vi.fn(async () => {
      const hungMe = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => {});
        },
      });
      return new Response(hungMe, { status: 200 });
    });
    const slowMeRes = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'k', serverId: 's1', isRebind: false },
      { ...baseDeps, fetchImpl: slowMeFetch as unknown as typeof fetch },
    );
    expect(slowMeRes).toEqual({ status: 'failed', reason: 'user_me_timeout' });
    expect(runCommand).not.toHaveBeenCalled();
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

  it('does not re-run installer on macOS after interactive sudo cancel/failure, and propagates non-zero PowerShell exit in -ImcodesNonInteractive', async () => {
    // 1. macOS interactive sudo ran and failed (or user hit Ctrl+C) -> stops immediately without falling through to sudo -n or osascript
    for (const err of [
      Object.assign(new Error('command exited with code 1'), { exitCode: 1 }),
      Object.assign(new Error('command exited with code null'), { exitCode: null, signal: 'SIGINT' }),
    ]) {
      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const outcome = await runBindControlledNodeScript({
        platform: 'darwin',
        scriptPath: '/tmp/install.sh',
        withRemoteDesktop: false,
        isRoot: false,
        isInteractiveTty: true,
        env: {},
        runCommand: async (file, args) => {
          calls.push({ file, args });
          throw err;
        },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.file).toBe('/usr/bin/sudo');
      expect(outcome).toBe((err as { signal?: string }).signal === 'SIGINT' ? 'declined' : 'failed');
    }

    // 2. macOS falls back to osascript ONLY when /usr/bin/sudo itself is missing (ENOENT before execution)
    const enoentCalls: Array<{ file: string; args: readonly string[] }> = [];
    const fallbackOutcome = await runBindControlledNodeScript({
      platform: 'darwin',
      scriptPath: '/tmp/install.sh',
      withRemoteDesktop: false,
      isRoot: false,
      isInteractiveTty: true,
      env: {},
      runCommand: async (file, args) => {
        enoentCalls.push({ file, args });
        if (file === '/usr/bin/sudo') {
          throw Object.assign(new Error('spawn sudo ENOENT'), { code: 'ENOENT' });
        }
      },
    });
    expect(fallbackOutcome).toBe('ok');
    expect(enoentCalls.map((c) => c.file)).toEqual(['/usr/bin/sudo', '/usr/bin/sudo', '/usr/bin/osascript']);

    // 3. Rendered PowerShell installer script propagates failures under -ImcodesNonInteractive while keeping last-line contract
    const { body: winPs } = renderControlledNodeInstallScript({
      serverUrl: 'https://app.example.test',
      installCode: INSTALL_CODE,
      os: 'win',
      arch: 'x64',
      windowsAuthenticodeSignerSha256: 'a'.repeat(64),
    });
    expect(winPs.trimEnd().split('\n').at(-1)?.trim()).toBe('Invoke-ImcodesInstall');
    expect(winPs).toContain('function Exit-ImcodesFailure');
    expect(winPs).toContain('if ($script:ImcodesNonInteractive) {\n    exit $Code\n  }');
    expect(winPs).toContain('Exit-ImcodesFailure -Code $LASTEXITCODE');
    expect(winPs).toContain("Write-Host 'IM.codes: administrator rights are required.' -ForegroundColor Red\n      exit 1");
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

  it('retries ticket mint once without withRemoteDesktop on HTTP 400 from legacy server, does not retry non-400 errors, and omits withRemoteDesktop on non-x64/win/mac', async () => {
    const tempRoot = await makeTempDir();

    // 1. Legacy server rejecting strict withRemoteDesktop with HTTP 400 retries once cleanly and forwards env.
    const legacyFetch = makeMintAndScriptFetch({
      onTicket: (body, n) => (
        n === 1 && body.withRemoteDesktop === true
          ? { status: 400, body: { error: 'invalid_body' } }
          : undefined
      ),
    });
    const ran: Array<{ file: string; args: readonly string[]; extraEnv?: Record<string, string> }> = [];
    const legacyOutcome = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 's_legacy', isRebind: false, withRemoteDesktop: true },
      {
        platform: 'linux',
        arch: 'x64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: legacyFetch.fetchImpl,
        runCommand: async (file, args, opts) => {
          ran.push({ file, args, extraEnv: opts.extraEnv });
        },
        isRoot: () => true,
        isScoped: () => false,
        log: () => {},
        warn: () => {},
      },
    );
    expect(legacyOutcome).toEqual({ status: 'installed', os: 'linux', arch: 'x64' });
    const legacyTickets = legacyFetch.calls.filter((c) => c.url.endsWith('/api/enroll/v2/ticket'));
    expect(legacyTickets).toHaveLength(2);
    expect(JSON.parse(legacyTickets[0]!.body!).withRemoteDesktop).toBe(true);
    expect('withRemoteDesktop' in JSON.parse(legacyTickets[1]!.body!)).toBe(false);
    expect(ran[0]!.extraEnv).toEqual({ IMCODES_INSTALL_REMOTE_DESKTOP: '1' });

    // 2. Repeated 400 after retry (genuine validation failure) fails without infinite loop.
    const persistent400 = makeMintAndScriptFetch({
      ticketStatus: 400,
      ticketBody: { error: 'invalid_body' },
    });
    const persistent400Outcome = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 's_bad', isRebind: false, withRemoteDesktop: true },
      {
        platform: 'linux',
        arch: 'x64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: persistent400.fetchImpl,
        runCommand: vi.fn(async () => {}),
        isScoped: () => false,
        log: () => {},
        warn: () => {},
      },
    );
    expect(persistent400Outcome).toEqual({ status: 'failed', reason: 'invalid_body' });
    expect(persistent400.calls.filter((c) => c.url.endsWith('/api/enroll/v2/ticket'))).toHaveLength(2);

    // 3. Non-400 error (e.g. 401/403/429) must NOT retry without withRemoteDesktop.
    const authFail = makeMintAndScriptFetch({ ticketStatus: 401, ticketBody: { error: 'unauthorized' } });
    const authOutcome = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 's_auth', isRebind: false, withRemoteDesktop: true },
      {
        platform: 'linux',
        arch: 'x64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: authFail.fetchImpl,
        runCommand: vi.fn(async () => {}),
        isScoped: () => false,
        log: () => {},
        warn: () => {},
      },
    );
    expect(authOutcome).toEqual({ status: 'failed', reason: 'unauthorized' });
    expect(authFail.calls.filter((c) => c.url.endsWith('/api/enroll/v2/ticket'))).toHaveLength(1);

    // 4. Windows, macOS, and Linux arm64 never send withRemoteDesktop even when withRemoteDesktop: true.
    for (const host of [
      { platform: 'win32' as const, arch: 'x64', script: '$ErrorActionPreference = "Stop"\nInvoke-ImcodesInstall\n' },
      { platform: 'darwin' as const, arch: 'arm64', script: SH_SCRIPT },
      { platform: 'linux' as const, arch: 'arm64', script: SH_SCRIPT },
    ]) {
      const m = makeMintAndScriptFetch({ scriptBody: host.script });
      const res = await installLocalControlledNodeOnBind(
        { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 's_other', isRebind: false, withRemoteDesktop: true },
        {
          platform: host.platform,
          arch: host.arch,
          env: {},
          tempRoot,
          identityPaths: [join(tempRoot, 'none.json')],
          fetchImpl: m.fetchImpl,
          runCommand: vi.fn(async () => {}),
          isRoot: () => true,
          isScoped: () => false,
          log: () => {},
          warn: () => {},
        },
      );
      expect(res.status).toBe('installed');
      const tc = m.calls.find((c) => c.url.endsWith('/api/enroll/v2/ticket'));
      expect('withRemoteDesktop' in JSON.parse(tc!.body!)).toBe(false);
    }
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

  it('triggers macOS permission onboarding hook only on non-scoped macOS install/setup success and swallows hook errors', async () => {
    const tempRoot = await makeTempDir('imcodes-bind-onboarding-');
    const makeFetch = () => vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
      if (url.endsWith('/api/machines')) return new Response(JSON.stringify([]), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        const sha = createHash('sha256').update(SH_SCRIPT).digest('hex');
        return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256: sha }), { status: 200 });
      }
      if (url.endsWith('/i/01ABCD2345EF')) return new Response(SH_SCRIPT, { status: 200 });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const macSpy = vi.fn(() => { throw new Error('open_failed'); });
    const macOutcome = await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 'srv_mac', isRebind: false },
      {
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: makeFetch(),
        runCommand: vi.fn(async () => {}),
        isRoot: () => true,
        isScoped: () => false,
        log: () => {},
        warn: () => {},
        openMacosPermissionOnboarding: macSpy,
      },
    );
    expect(macOutcome).toEqual({ status: 'installed', os: 'mac', arch: 'universal' });
    expect(macSpy).toHaveBeenCalledTimes(1);

    const linuxSpy = vi.fn();
    await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 'srv_linux', isRebind: false },
      {
        platform: 'linux',
        arch: 'x64',
        env: {},
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: makeFetch(),
        runCommand: vi.fn(async () => {}),
        isRoot: () => true,
        isScoped: () => false,
        log: () => {},
        warn: () => {},
        openMacosPermissionOnboarding: linuxSpy,
      },
    );
    expect(linuxSpy).not.toHaveBeenCalled();

    const scopedSpy = vi.fn();
    await installLocalControlledNodeOnBind(
      { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: 'srv_scoped', isRebind: false },
      {
        platform: 'darwin',
        arch: 'arm64',
        env: { IMCODES_HOME: tempRoot },
        tempRoot,
        identityPaths: [join(tempRoot, 'none.json')],
        fetchImpl: makeFetch(),
        runCommand: vi.fn(async () => {}),
        isRoot: () => true,
        log: () => {},
        warn: () => {},
        openMacosPermissionOnboarding: scopedSpy,
      },
    );
    expect(scopedSpy).not.toHaveBeenCalled();
  });

  it('marks macOS elevated child commands so bind launches onboarding at most once (and zero times when scoped)', async () => {
    const tempRoot = await makeTempDir();
    const makeFetch = () => makeMintAndScriptFetch({
      scriptBody: SH_SCRIPT,
      installCommand: `curl -fsSL https://app.example.test/i/${INSTALL_CODE} | sh`,
    }).fetchImpl;

    const extractDarwinChildEnv = (
      file: string,
      args: readonly string[],
      extraEnv?: Record<string, string>,
    ): NodeJS.ProcessEnv => {
      if (file === '/bin/sh') {
        return { ...(extraEnv ?? {}) };
      }
      if (file === '/usr/bin/sudo') {
        const shCmd = args[args.indexOf('-c') + 1] ?? '';
        expect(shCmd).toContain('IMCODES_SKIP_POST_INSTALL_ONBOARDING=1');
        // sudo env_reset strips caller IMCODES_HOME, leaving only explicit inline assignment.
        return { IMCODES_SKIP_POST_INSTALL_ONBOARDING: '1' };
      }
      if (file === '/usr/bin/osascript') {
        const scriptExpr = args.join('\n');
        expect(scriptExpr).toContain('IMCODES_SKIP_POST_INSTALL_ONBOARDING=1 /bin/sh');
        // osascript admin shell strips caller IMCODES_HOME, leaving only explicit inline assignment.
        return { IMCODES_SKIP_POST_INSTALL_ONBOARDING: '1' };
      }
      throw new Error(`unexpected runner ${file}`);
    };

    for (const mode of ['root', 'tty_sudo', 'nopass_sudo', 'osascript'] as const) {
      let onboardingTotal = 0;
      const runCommand: BindControlledNodeCommandRunner = async (file, args, opts) => {
        if (file === '/usr/bin/sudo' && args[0] === '-n' && args[1] === 'true') {
          if (mode === 'nopass_sudo') return;
          throw new Error('passwordless sudo disabled');
        }
        if (mode === 'osascript' && file === '/usr/bin/sudo') {
          throw Object.assign(new Error('spawn sudo ENOENT'), { code: 'ENOENT' });
        }
        const childEnv = extractDarwinChildEnv(file, args, opts?.extraEnv);
        await triggerStandaloneControlledNodePostInstallOnboarding({
          installerLaunch: true,
          disposition: 'handoff_complete',
          platform: 'darwin',
          env: childEnv,
          openOrQueue: async () => {
            onboardingTotal += 1;
            return 'launched';
          },
        });
      };

      const res = await installLocalControlledNodeOnBind(
        { workerUrl: 'https://app.example.test', apiKey: 'api-secret', serverId: `srv_${mode}`, isRebind: false },
        {
          platform: 'darwin',
          arch: 'arm64',
          env: {},
          tempRoot,
          identityPaths: [join(tempRoot, 'none.json')],
          fetchImpl: makeFetch(),
          runCommand,
          isRoot: () => mode === 'root',
          isInteractiveTty: () => mode === 'tty_sudo' || mode === 'osascript',
          isScoped: () => false,
          log: () => {},
          warn: () => {},
          openMacosPermissionOnboarding: async () => { onboardingTotal += 1; },
        },
      );
      expect(res).toEqual({ status: 'installed', os: 'mac', arch: 'universal' });
      expect(onboardingTotal).toBe(1);
    }

    // Even if runBindControlledNodeScript is invoked under scoped IMCODES_HOME and sudo/osascript strips env,
    // inner CLI onboarding remains skipped (0 launches).
    let scopedInnerLaunches = 0;
    const scopedOutcome = await runBindControlledNodeScript({
      platform: 'darwin',
      scriptPath: '/tmp/install.sh',
      withRemoteDesktop: false,
      isRoot: false,
      isInteractiveTty: false,
      env: { IMCODES_HOME: tempRoot },
      runCommand: async (file, args, opts) => {
        if (file === '/usr/bin/sudo' && args[0] === '-n' && args[1] === 'true') {
          throw new Error('no nopasswd');
        }
        const childEnv = extractDarwinChildEnv(file, args, opts?.extraEnv);
        await triggerStandaloneControlledNodePostInstallOnboarding({
          installerLaunch: true,
          disposition: 'handoff_complete',
          platform: 'darwin',
          env: childEnv,
          openOrQueue: async () => {
            scopedInnerLaunches += 1;
            return 'launched';
          },
        });
      },
    });
    expect(scopedOutcome).toBe('ok');
    expect(scopedInnerLaunches).toBe(0);
  });
});
