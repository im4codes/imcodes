import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PC_APP_LOCAL_NODE_CHANNELS,
  createPcAppLocalNodeController,
  defaultPublicIdentityCandidatePaths,
  resolvePcAppLocalNodeArtifactTarget,
  type PcAppLocalNodeControllerDeps,
} from '../src/local-node-ipc.js';
import { triggerStandaloneControlledNodePostInstallOnboarding } from '../../../src/node/macos-privacy-settings.js';
import { BindCoordinator } from '../src/bind.js';
import { createPcAppShell } from '../src/shell.js';
import type { PcAppIpcFrameLike, PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

function createMockIpcMain() {
  const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown>();
  const ipcMain: PcAppIpcMainLike = {
    handle: (channel, handler) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  return { ipcMain, handlers };
}

describe('PC App local controlled-node IPC', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDeps(overrides: Partial<PcAppLocalNodeControllerDeps> = {}): PcAppLocalNodeControllerDeps {
    const dir = makeTempDir('pc-app-localnode-');
    return {
      platform: 'linux',
      arch: 'x64',
      isTrustedSender: () => true,
      getCurrentTrustedOrigin: () => 'https://im.example',
      getLocalBoundServerId: () => 'srv-local-host',
      getSessionCookies: async () => ({ sessionValue: 'sess-cookie', csrfValue: 'csrf-cookie' }),
      identityPaths: [join(dir, 'public-identity.json')],
      tempRoot: dir,
      fetchImpl: vi.fn(async () => new Response('', { status: 404 })),
      runCommand: vi.fn(async () => {}),
      isRoot: () => true,
      pollAttempts: 2,
      pollIntervalMs: 0,
      sendToRenderer: vi.fn(),
      ...overrides,
    };
  }

  it('rejects untrusted IPC senders and masks foreign-server nodeId with boundToDifferentServer=true', async () => {
    const dir = makeTempDir('pc-app-localnode-id-');
    const idPath = join(dir, 'public-identity.json');
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://other.example' }));

    const { ipcMain, handlers } = createMockIpcMain();
    let trusted = false;
    const controller = createPcAppLocalNodeController(makeDeps({
      isTrustedSender: () => trusted,
      identityPaths: [idPath],
    }));
    controller.registerIpc(ipcMain);

    const getStatus = handlers.get(PC_APP_LOCAL_NODE_CHANNELS.getStatus)!;
    const install = handlers.get(PC_APP_LOCAL_NODE_CHANNELS.installThisComputer)!;
    const ev: PcAppIpcInvokeEventLike = { sender: { id: 1 } };

    await expect(getStatus(ev)).rejects.toThrow(/untrusted_local_node_ipc_sender/);
    await expect(install(ev)).rejects.toThrow(/untrusted_local_node_ipc_sender/);

    trusted = true;
    expect(await getStatus(ev)).toEqual({
      currentOrigin: 'https://im.example',
      nodeId: null,
      identityServerOrigin: 'https://other.example',
      boundToDifferentServer: true,
      localBoundServerId: 'srv-local-host',
      canInstallThisComputer: true,
      installing: false,
    });

    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));
    expect(await getStatus(ev)).toEqual({
      currentOrigin: 'https://im.example',
      nodeId: '1234567890',
      identityServerOrigin: 'https://im.example',
      boundToDifferentServer: false,
      localBoundServerId: 'srv-local-host',
      canInstallThisComputer: true,
      installing: false,
    });

    controller.unregisterIpc(ipcMain);
    expect(handlers.size).toBe(0);
  });

  it('executes installThisComputer end-to-end (user/me -> enroll/v2/ticket -> /i/<code> -> elevate) and returns newly written nodeId', async () => {
    const dir = makeTempDir('pc-app-localnode-e2e-');
    const idPath = join(dir, 'public-identity.json');
    const sendToRenderer = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === 'https://im.example/api/auth/user/me') {
        expect(headers.get('cookie')).toBe('rcc_session=sess-cookie; rcc_csrf=csrf-cookie');
        return new Response(JSON.stringify({ id: 'usr_123' }), { status: 200 });
      }
      if (url === 'https://im.example/api/enroll/v2/ticket') {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          version: 2,
          os: 'linux',
          arch: 'x64',
          abiProfile: 'edge',
          delivery: 'install_command',
          hostServerId: 'srv-local-host',
        });
        expect(headers.get('origin')).toBe('https://im.example');
        expect(headers.get('x-csrf-token')).toBeTruthy();
        expect(headers.get('x-imcodes-expected-user-id')).toBe('usr_123');
        const installScriptSha256 = createHash('sha256').update('#!/bin/sh\necho installed\n').digest('hex');
        return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256 }), { status: 200 });
      }
      if (url === 'https://im.example/i/01ABCD2345EF') {
        expect(init?.redirect).toBe('error');
        return new Response('#!/bin/sh\necho installed\n', { status: 200 });
      }
      return new Response('', { status: 404 });
    });

    const controller = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      identityPaths: [idPath],
      tempRoot: dir,
      fetchImpl: fetchMock as unknown as typeof fetch,
      runCommand: vi.fn(async () => {
        writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '9876543210', serverUrl: 'https://im.example' }));
      }),
      sendToRenderer,
    }));

    const result = await controller.installThisComputer();
    expect(result).toEqual({ ok: true, nodeId: '9876543210', localBoundServerId: 'srv-local-host' });
    expect(sendToRenderer).toHaveBeenCalled();
  });

  it('uses RunAs env var on Windows without interpolating temp script path and maps UAC decline', async () => {
    const dir = makeTempDir('pc-app-localnode-win-');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        const installScriptSha256 = createHash('sha256').update('Invoke-ImcodesInstall -Code "01ABCD2345EF"').digest('hex');
        return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256 }), { status: 200 });
      }
      if (url.endsWith('/i/01ABCD2345EF')) return new Response('Invoke-ImcodesInstall -Code "01ABCD2345EF"', { status: 200 });
      return new Response('', { status: 404 });
    });
    const runCommand = vi.fn(async (_file: string, args: readonly string[], _timeout: number, extraEnv?: Record<string, string>) => {
      expect(args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand']);
      const encoded = args[args.length - 1]!;
      const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
      expect(decoded).toContain('$env:IMCODES_NODE_INSTALL_SCRIPT');
      expect(decoded).toContain('-WindowStyle Hidden');
      expect(decoded).toContain('-Verb RunAs -WindowStyle Hidden -PassThru -Wait');
      expect(decoded).toContain('-ImcodesNonInteractive');
      expect(decoded).not.toContain(dir);
      expect(extraEnv?.IMCODES_NODE_INSTALL_SCRIPT).toContain('.ps1');
      throw new Error('The operation was canceled by the user (1223)');
    });

    const controller = createPcAppLocalNodeController(makeDeps({
      platform: 'win32',
      arch: 'x64',
      tempRoot: dir,
      fetchImpl: fetchMock as unknown as typeof fetch,
      runCommand,
    }));

    expect(await controller.installThisComputer()).toEqual({ ok: false, errorCode: 'elevation_declined' });
  });

  it('guards in-flight concurrent installation calls, missing cookies, and unsupported platforms', async () => {
    const unsupported = createPcAppLocalNodeController(makeDeps({ platform: 'freebsd', arch: 'arm' }));
    expect(await unsupported.installThisComputer()).toEqual({ ok: false, errorCode: 'unsupported_platform' });

    const noCookie = createPcAppLocalNodeController(makeDeps({
      getSessionCookies: async () => ({ sessionValue: null, csrfValue: null }),
    }));
    expect(await noCookie.installThisComputer()).toEqual({ ok: false, errorCode: 'not_authenticated' });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => { releaseFetch = r; });
    const controller = createPcAppLocalNodeController(makeDeps({
      fetchImpl: (async () => {
        await gate;
        return new Response('', { status: 401 });
      }) as unknown as typeof fetch,
    }));

    const p1 = controller.installThisComputer();
    const p2 = await controller.installThisComputer();
    expect(p2).toEqual({ ok: false, errorCode: 'in_flight' });
    releaseFetch();
    expect(await p1).toEqual({ ok: false, errorCode: 'not_authenticated' });
  });

  it('wires top-level trusted origin enforcement inside createPcAppShell for localNode IPC', async () => {
    const userDataDir = makeTempDir('pc-app-localnode-shell-');
    const { ipcMain, handlers } = createMockIpcMain();
    let mainUrl = '';
    const topFrame: PcAppIpcFrameLike = {
      get url() { return mainUrl; },
      detached: false,
      parent: null,
      isDestroyed: () => false,
    };
    topFrame.top = topFrame;

    const session = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      clearStorageData: vi.fn(async () => {}),
      cookies: { on: vi.fn(), get: vi.fn(async () => []) },
    });
    const fakeWebContents = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => false,
      getURL: () => mainUrl,
      get mainFrame() { return topFrame; },
      setWindowOpenHandler: vi.fn(),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      toggleDevTools: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
      send: vi.fn(),
      session,
    });

    const shell = createPcAppShell({
      platform: 'darwin',
      appName: 'IM.codes',
      userDataDir,
      ipcMain,
      writeClipboardText: vi.fn(),
      createMainWindow: () => ({
        isDestroyed: () => false,
        on: vi.fn(),
        focus: vi.fn(),
        loadURL: async (url: string) => { mainUrl = url; },
        webContents: fakeWebContents as never,
      }),
      createPromptWindow: vi.fn() as never,
      setApplicationMenu: vi.fn(),
      openExternal: vi.fn(),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0 })),
      detectLocalBoundOrigin: () => null,
      bindDeps: { execFileAsync: vi.fn(async () => ({ stdout: '', stderr: '' })) } as never,
      localNodeDeps: {
        identityPaths: [join(userDataDir, 'missing-public-identity.json')],
      },
    });

    try {
      await shell.ensureWindow();
      const getStatus = handlers.get(PC_APP_LOCAL_NODE_CHANNELS.getStatus)!;
      await expect(getStatus({ sender: fakeWebContents, senderFrame: topFrame }))
        .rejects.toThrow(/untrusted_local_node_ipc_sender/);

      await shell.addAndSelectServer('https://app.example.com', 'Primary');
      expect(await getStatus({ sender: fakeWebContents, senderFrame: topFrame })).toMatchObject({
        currentOrigin: 'https://app.example.com',
        canInstallThisComputer: true,
      });
      const iframeFrame: PcAppIpcFrameLike = {
        url: 'https://app.example.com/sub',
        parent: topFrame,
        top: topFrame,
        detached: false,
        isDestroyed: () => false,
      };
      await expect(getStatus({ sender: fakeWebContents, senderFrame: iframeFrame })).rejects.toThrow(/untrusted_local_node_ipc_sender/);
    } finally {
      await shell.dispose();
    }
    expect(handlers.has(PC_APP_LOCAL_NODE_CHANNELS.getStatus)).toBe(false);
    expect(handlers.has(PC_APP_LOCAL_NODE_CHANNELS.installThisComputer)).toBe(false);
  });

  it('rejects mint responses missing installScriptSha256 before downloading or elevating', async () => {
    const tempDir = makeTempDir('pc-app-missing-sha-');
    const runCommand = vi.fn(async () => {});
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) {
        return new Response(JSON.stringify({ id: 'u-1' }), { status: 200 });
      }
      if (url.endsWith('/api/enroll/v2/ticket')) {
        return new Response(JSON.stringify({ installCode: 'code1234', installCommand: 'curl ...' }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const ctrl = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: tempDir,
      fetchImpl: fetchMock as unknown as typeof fetch,
      runCommand,
    }));

    const res = await ctrl.installThisComputer();
    expect(res).toEqual({ ok: false, errorCode: 'mint_failed' });
    expect(runCommand).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('fails closed on installer script SHA-256 mismatch without staging or elevating', async () => {
    const tempDir = makeTempDir('pc-app-bad-sha-');
    const runCommand = vi.fn(async () => {});
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) {
        return new Response(JSON.stringify({ id: 'u-1' }), { status: 200 });
      }
      if (url.endsWith('/api/enroll/v2/ticket')) {
        return new Response(JSON.stringify({
          installCode: '01ABCD2345EF',
          installScriptSha256: 'a'.repeat(64),
        }), { status: 200 });
      }
      if (url.endsWith('/i/01ABCD2345EF')) {
        return new Response('#!/bin/sh\necho tampered\n', { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const ctrl = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: tempDir,
      fetchImpl: fetchMock as unknown as typeof fetch,
      runCommand,
    }));

    const res = await ctrl.installThisComputer();
    expect(res).toEqual({ ok: false, errorCode: 'download_failed' });
    expect(runCommand).not.toHaveBeenCalled();
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it('stages verified Windows installer privately and quotes space/ampersand paths safely in RunAs', async () => {
    const baseTmp = makeTempDir('pc-app-win-tmp-');
    const spacedTemp = join(baseTmp, 'Alice Smith & Co');
    mkdirSync(spacedTemp, { recursive: true });
    const scriptBody = 'Invoke-ImcodesInstall -Code "01ABCD2345EF"\r\n';
    const expectedSha = createHash('sha256').update(Buffer.from(scriptBody, 'utf8')).digest('hex');
    const seenCmds: Array<{ file: string; args: readonly string[]; env?: Record<string, string> }> = [];
    const ctrl = createPcAppLocalNodeController(makeDeps({
      platform: 'win32',
      arch: 'x64',
      tempRoot: spacedTemp,
      identityPaths: [join(baseTmp, 'pub-identity.json')],
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/user/me')) {
          return new Response(JSON.stringify({ id: 'u-1' }), { status: 200 });
        }
        if (url.endsWith('/api/enroll/v2/ticket')) {
          return new Response(JSON.stringify({
            installCode: '01ABCD2345EF',
            installScriptSha256: expectedSha,
          }), { status: 200 });
        }
        if (url.endsWith('/i/01ABCD2345EF')) {
          return new Response(scriptBody, { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }) as unknown as typeof fetch,
      runCommand: vi.fn(async (file, args, _timeout, extraEnv) => {
        seenCmds.push({ file, args, env: extraEnv });
        writeFileSync(join(baseTmp, 'pub-identity.json'), JSON.stringify({
          version: 1,
          nodeId: '9988776655',
          serverUrl: 'https://im.example',
        }));
      }),
    }));

    const res = await ctrl.installThisComputer();
    expect(res.ok).toBe(true);
    expect(seenCmds).toHaveLength(1);
    expect(seenCmds[0].file).toMatch(/powershell\.exe$/i);
    expect(seenCmds[0].args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand']);
    const psScript = Buffer.from(seenCmds[0].args[5]!, 'base64').toString('utf16le');
    expect(psScript).toContain('$env:IMCODES_NODE_INSTALL_SCRIPT');
    expect(psScript).toContain('$argLine =');
    expect(psScript).toContain('-ArgumentList $argLine');
    expect(psScript).not.toContain('Alice Smith & Co');
    expect(seenCmds[0].env?.IMCODES_NODE_INSTALL_SCRIPT).toContain('Alice Smith & Co');
    expect(seenCmds[0].env?.IMCODES_NODE_INSTALL_SCRIPT).toMatch(/install\.ps1$/);
    expect(readdirSync(spacedTemp)).toEqual([]);
  });

  it('aborts installThisComputer when the trusted server origin changes mid-flow or post-elevation', async () => {
    const baseTmp = makeTempDir('pc-app-origin-switch-');
    let currentOrigin: string | null = 'https://im.example';
    const scriptBody = '#!/bin/sh\necho ok\n';
    const expectedSha = createHash('sha256').update(Buffer.from(scriptBody, 'utf8')).digest('hex');

    // Case 1: switched during download before elevation
    const runCommandBefore = vi.fn(async () => {});
    const ctrlBefore = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: baseTmp,
      getCurrentTrustedOrigin: () => currentOrigin,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'u-1' }), { status: 200 });
        if (url.endsWith('/api/enroll/v2/ticket')) {
          return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256: expectedSha }), { status: 200 });
        }
        if (url.endsWith('/i/01ABCD2345EF')) {
          currentOrigin = 'https://other.example.com';
          return new Response(scriptBody, { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }) as unknown as typeof fetch,
      runCommand: runCommandBefore,
    }));
    const resBefore = await ctrlBefore.installThisComputer();
    expect(resBefore).toEqual({ ok: false, errorCode: 'untrusted_origin' });
    expect(runCommandBefore).not.toHaveBeenCalled();

    // Case 2: switched via invalidateOriginContext() during elevation/post-install
    currentOrigin = 'https://im.example';
    const ctrlDuring = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: baseTmp,
      getCurrentTrustedOrigin: () => currentOrigin,
      identityPaths: [join(baseTmp, 'pub-id.json')],
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'u-1' }), { status: 200 });
        if (url.endsWith('/api/enroll/v2/ticket')) {
          return new Response(JSON.stringify({ installCode: '01ABCD2345GH', installScriptSha256: expectedSha }), { status: 200 });
        }
        if (url.endsWith('/i/01ABCD2345GH')) return new Response(scriptBody, { status: 200 });
        throw new Error(`unexpected fetch: ${url}`);
      }) as unknown as typeof fetch,
      runCommand: vi.fn(async () => {
        currentOrigin = 'https://other.example.com';
        ctrlDuring.invalidateOriginContext();
      }),
    }));
    const resDuring = await ctrlDuring.installThisComputer();
    expect(resDuring).toEqual({ ok: false, errorCode: 'untrusted_origin' });
  });

  it('aborts darwin and linux elevation immediately after an in-flight sudo -n true probe if origin switches', async () => {
    const baseTmp = makeTempDir('pc-app-sudo-probe-');
    const scriptBody = '#!/bin/sh\necho ok\n';
    const expectedSha = createHash('sha256').update(Buffer.from(scriptBody, 'utf8')).digest('hex');

    for (const plat of ['darwin', 'linux'] as const) {
      for (const probeSucceeds of [true, false]) {
        let currentOrigin: string | null = 'https://im.example';
        let releaseProbe!: () => void;
        const probeStarted = new Promise<void>((resolve) => {
          // resolved inside runCommand when sudo -n true begins
          void resolve;
        });
        let signalProbeStarted!: () => void;
        const waitProbeStarted = new Promise<void>((resolve) => { signalProbeStarted = resolve; });
        const elevatedCalls: Array<{ file: string; args: readonly string[] }> = [];

        const ctrl = createPcAppLocalNodeController(makeDeps({
          platform: plat,
          arch: 'x64',
          tempRoot: baseTmp,
          isRoot: () => false,
          getCurrentTrustedOrigin: () => currentOrigin,
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'u-1' }), { status: 200 });
            if (url.endsWith('/api/enroll/v2/ticket')) {
              return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256: expectedSha }), { status: 200 });
            }
            if (url.endsWith('/i/01ABCD2345EF')) return new Response(scriptBody, { status: 200 });
            throw new Error(`unexpected fetch: ${url}`);
          }) as unknown as typeof fetch,
          runCommand: vi.fn(async (file, args) => {
            if (file.endsWith('sudo') && args[0] === '-n' && args[1] === 'true') {
              signalProbeStarted();
              await new Promise<void>((resolve) => { releaseProbe = resolve; });
              if (!probeSucceeds) throw new Error('sudo required password');
              return;
            }
            elevatedCalls.push({ file, args });
          }),
        }));

        const pendingInstall = ctrl.installThisComputer();
        await waitProbeStarted;
        currentOrigin = 'https://other.example.com';
        ctrl.invalidateOriginContext();
        releaseProbe();

        const outcome = await pendingInstall;
        expect(outcome).toEqual({ ok: false, errorCode: 'untrusted_origin' });
        expect(elevatedCalls).toEqual([]);
        void probeStarted;
      }
    }
  });

  it('supports linux arm64 artifact targets and checks Rust edge identity paths before legacy TS paths', () => {
    expect(resolvePcAppLocalNodeArtifactTarget('linux', 'arm64')).toEqual({ os: 'linux', arch: 'arm64' });
    expect(resolvePcAppLocalNodeArtifactTarget('linux', 'x64')).toEqual({ os: 'linux', arch: 'x64' });
    expect(resolvePcAppLocalNodeArtifactTarget('darwin', 'arm64')).toEqual({ os: 'mac', arch: 'universal' });
    expect(resolvePcAppLocalNodeArtifactTarget('win32', 'x64')).toEqual({ os: 'win', arch: 'x64' });

    expect(defaultPublicIdentityCandidatePaths('linux')).toEqual([
      '/etc/imcodes/node/public-identity.json',
      '/var/lib/imcodes-node/public-identity.json',
    ]);
    expect(defaultPublicIdentityCandidatePaths('darwin')).toEqual([
      '/etc/imcodes/node/public-identity.json',
      '/Library/Application Support/imcodes/public-identity.json',
      '/Library/Application Support/imcodes-node/public-identity.json',
    ]);
    expect(defaultPublicIdentityCandidatePaths('win32', { ProgramData: 'D:\\ProgramData' })).toEqual([
      'D:\\ProgramData\\IM.codes\\node\\public-identity.json',
      'D:\\ProgramData\\imcodes\\public-identity.json',
      'D:\\ProgramData\\imcodes-node\\public-identity.json',
    ]);
  });

  it('triggers macOS permission onboarding hook best-effort after macOS installThisComputer and skips scoped or non-macOS installs', async () => {
    const makeMacSetup = (opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; hook?: () => void }) => {
      const dir = makeTempDir('pc-app-localnode-onboarding-');
      const idPath = join(dir, 'public-identity.json');
      const script = '#!/bin/sh\necho installed\n';
      const sha = createHash('sha256').update(script).digest('hex');
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
        if (url.endsWith('/api/enroll/v2/ticket')) {
          return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256: sha }), { status: 200 });
        }
        if (url.endsWith('/i/01ABCD2345EF')) return new Response(script, { status: 200 });
        return new Response('', { status: 404 });
      });
      return createPcAppLocalNodeController(makeDeps({
        platform: opts.platform ?? 'darwin',
        arch: 'arm64',
        env: opts.env ?? {},
        identityPaths: [idPath],
        tempRoot: dir,
        fetchImpl: fetchMock as unknown as typeof fetch,
        runCommand: vi.fn(async () => {
          writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '9876543210', serverUrl: 'https://im.example' }));
        }),
        openMacosPermissionOnboarding: opts.hook,
      }));
    };

    const macHook = vi.fn(() => { throw new Error('open failed'); });
    const macResult = await makeMacSetup({ platform: 'darwin', env: {}, hook: macHook }).installThisComputer();
    expect(macResult).toEqual({ ok: true, nodeId: '9876543210', localBoundServerId: 'srv-local-host' });
    expect(macHook).toHaveBeenCalledTimes(1);

    const scopedHook = vi.fn();
    await makeMacSetup({ platform: 'darwin', env: { IMCODES_HOME: '/tmp/scoped' }, hook: scopedHook }).installThisComputer();
    expect(scopedHook).not.toHaveBeenCalled();

    const linuxHook = vi.fn();
    await makeMacSetup({ platform: 'linux', env: {}, hook: linuxHook }).installThisComputer();
    expect(linuxHook).not.toHaveBeenCalled();
  });

  it('marks macOS elevated child commands so PC App launches onboarding at most once and zero times when scoped even after sudo/osascript env reset', async () => {
    for (const mode of ['root', 'nopass_sudo', 'osascript'] as const) {
      for (const scoped of [false, true] as const) {
        const dir = makeTempDir(`pc-app-elevated-${mode}-${scoped ? 'scoped' : 'normal'}-`);
        const idPath = join(dir, 'public-identity.json');
        const script = '#!/bin/sh\necho installed\n';
        const sha = createHash('sha256').update(script).digest('hex');
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
          if (url.endsWith('/api/enroll/v2/ticket')) {
            return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256: sha }), { status: 200 });
          }
          if (url.endsWith('/i/01ABCD2345EF')) return new Response(script, { status: 200 });
          return new Response('', { status: 404 });
        });

        let onboardingCount = 0;
        const ctrl = createPcAppLocalNodeController(makeDeps({
          platform: 'darwin',
          arch: 'arm64',
          env: scoped ? { IMCODES_HOME: join(dir, 'scoped') } : {},
          isRoot: () => mode === 'root',
          identityPaths: [idPath],
          tempRoot: dir,
          fetchImpl: fetchMock as unknown as typeof fetch,
          runCommand: vi.fn(async (file, args, _timeoutMs, extraEnv) => {
            if (file === '/usr/bin/sudo' && args[0] === '-n' && args[1] === 'true') {
              if (mode === 'nopass_sudo') return;
              throw new Error('passwordless sudo unavailable');
            }
            let childEnv: NodeJS.ProcessEnv;
            if (file === '/bin/sh') {
              expect(extraEnv?.IMCODES_SKIP_POST_INSTALL_ONBOARDING).toBe('1');
              childEnv = { ...(extraEnv ?? {}) };
            } else if (file === '/usr/bin/sudo') {
              const shCmd = args[args.indexOf('-c') + 1] ?? '';
              expect(shCmd).toContain('IMCODES_SKIP_POST_INSTALL_ONBOARDING=1');
              // sudo env_reset drops caller IMCODES_HOME; only explicit assignment survives.
              childEnv = { IMCODES_SKIP_POST_INSTALL_ONBOARDING: '1' };
            } else if (file === '/usr/bin/osascript') {
              expect(args.join('\n')).toContain('IMCODES_SKIP_POST_INSTALL_ONBOARDING=1 /bin/sh');
              // osascript admin shell drops caller IMCODES_HOME; only explicit assignment survives.
              childEnv = { IMCODES_SKIP_POST_INSTALL_ONBOARDING: '1' };
            } else {
              throw new Error(`unexpected elevated command: ${file}`);
            }
            await triggerStandaloneControlledNodePostInstallOnboarding({
              installerLaunch: true,
              disposition: 'handoff_complete',
              platform: 'darwin',
              env: childEnv,
              openOrQueue: async () => {
                onboardingCount += 1;
                return 'launched';
              },
            });
            writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '9876543210', serverUrl: 'https://im.example' }));
          }),
          openMacosPermissionOnboarding: async () => { onboardingCount += 1; },
        }));

        const res = await ctrl.installThisComputer();
        expect(res).toEqual({ ok: true, nodeId: '9876543210', localBoundServerId: 'srv-local-host' });
        expect(onboardingCount).toBe(scoped ? 0 : 1);
      }
    }
  });

  function makeLocalPanelFetchHarness(opts: {
    origin?: string;
    nodeId?: string;
    initialClaimState?: 'unclaimed' | 'claimed';
    postConfirmClaimState?: 'unclaimed' | 'claimed';
    qrUrlOverride?: string;
    actionStatus?: number;
    actionBody?: Record<string, unknown>;
    confirmStatus?: number;
    confirmBody?: Record<string, unknown>;
    panelReachable?: boolean;
    onBeforeConfirm?: () => void;
    onBeforeState?: () => Promise<void> | void;
  } = {}) {
    const origin = opts.origin ?? 'https://im.example';
    const nodeId = opts.nodeId ?? '1234567890';
    let currentClaimState: 'unclaimed' | 'claimed' = opts.initialClaimState ?? 'unclaimed';
    const calls: Array<{ url: string; method: string; headers: Headers; body: string | null; redirect: RequestRedirect | undefined }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : null;
      calls.push({ url, method, headers, body, redirect: init?.redirect });

      if (url.startsWith('http://127.0.0.1:43751') && opts.panelReachable === false) {
        throw new Error('ECONNREFUSED');
      }

      if (url === 'http://127.0.0.1:43751/' && method === 'GET') {
        expect(headers.get('cookie')).toBeNull();
        expect(headers.get('x-csrf-token')).toBeNull();
        const res = new Response('<html><script>var B={"csrf":"local-csrf-tok"};</script></html>', {
          status: 200,
          headers: {
            'set-cookie': 'aidesk-local-session=local-sess-tok; HttpOnly; SameSite=Strict; Path=/',
          },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }

      if (url === 'http://127.0.0.1:43751/api/state' && method === 'GET') {
        await opts.onBeforeState?.();
        expect(headers.get('cookie')).toBe('aidesk-local-session=local-sess-tok');
        const res = new Response(JSON.stringify({ publicNodeId: nodeId, claimState: currentClaimState }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }

      if (url === 'http://127.0.0.1:43751/api/action' && method === 'POST') {
        expect(headers.get('cookie')).toBe('aidesk-local-session=local-sess-tok');
        expect(headers.get('origin')).toBe('http://127.0.0.1:43751');
        expect(headers.get('x-aidesk-csrf')).toBe('local-csrf-tok');
        expect(JSON.parse(body ?? '{}')).toEqual({ action: 'qr_claim_start' });
        const status = opts.actionStatus ?? 200;
        const payload = opts.actionBody ?? {
          ok: true,
          qrClaim: {
            status: 'pending',
            qrUrl: opts.qrUrlOverride ?? `${origin}/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd`,
          },
        };
        const res = new Response(JSON.stringify(payload), { status });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }

      if (url === `${origin}/api/qr-auth/confirm` && method === 'POST') {
        opts.onBeforeConfirm?.();
        expect(headers.get('origin')).toBe(origin);
        expect(headers.get('cookie')).toBe('rcc_session=sess-cookie; rcc_csrf=csrf-cookie');
        expect(headers.get('x-csrf-token')).toBe('csrf-cookie');
        expect(headers.get('x-aidesk-csrf')).toBeNull();
        currentClaimState = opts.postConfirmClaimState ?? 'claimed';
        const res = new Response(JSON.stringify(opts.confirmBody ?? { ok: true, claimState: currentClaimState }), {
          status: opts.confirmStatus ?? 200,
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }

      return new Response('', { status: 404 });
    });

    return { fetchMock, calls };
  }

  it('auto-claims same-origin unclaimed local node via local panel with zero elevation and strict cookie isolation', async () => {
    const dir = makeTempDir('pc-app-autoclaim-ok-');
    const idPath = join(dir, 'public-identity.json');
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));

    const harness = makeLocalPanelFetchHarness();
    const sendToRenderer = vi.fn();
    const runCommand = vi.fn(async () => {});
    const ctrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      fetchImpl: harness.fetchMock as unknown as typeof fetch,
      runCommand,
      sendToRenderer,
    }));

    const result = await ctrl.tryAutoClaimLocalNode();
    expect(result).toEqual({ outcome: 'claimed', nodeId: '1234567890' });
    expect(runCommand).not.toHaveBeenCalled();
    expect(harness.calls.every((c) => c.redirect === 'error')).toBe(true);
    expect(harness.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET http://127.0.0.1:43751/',
      'GET http://127.0.0.1:43751/api/state',
      'POST http://127.0.0.1:43751/api/action',
      'POST https://im.example/api/qr-auth/confirm',
      'GET http://127.0.0.1:43751/api/state',
    ]);
    expect(sendToRenderer).toHaveBeenCalledWith(
      PC_APP_LOCAL_NODE_CHANNELS.changed,
      expect.objectContaining({ currentOrigin: 'https://im.example', nodeId: '1234567890' }),
    );
  });

  it('installThisComputer uses zero-elevation claim fast path for same-origin unclaimed node without calling enroll ticket or runCommand', async () => {
    const dir = makeTempDir('pc-app-fastpath-');
    const idPath = join(dir, 'public-identity.json');
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));

    const harness = makeLocalPanelFetchHarness();
    const runCommand = vi.fn(async () => {});
    const ctrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      fetchImpl: harness.fetchMock as unknown as typeof fetch,
      runCommand,
    }));

    const res = await ctrl.installThisComputer();
    expect(res).toEqual({ ok: true, nodeId: '1234567890', localBoundServerId: 'srv-local-host' });
    expect(runCommand).not.toHaveBeenCalled();
    expect(harness.calls.some((c) => c.url.includes('/api/enroll/v2/ticket'))).toBe(false);
    expect(harness.calls.some((c) => c.url === 'https://im.example/api/qr-auth/confirm')).toBe(true);
  });

  it('skips auto-claim cleanly when local node is already claimed, and falls back to elevated install on manual click', async () => {
    const dir = makeTempDir('pc-app-already-claimed-');
    const idPath = join(dir, 'public-identity.json');
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));

    const harness = makeLocalPanelFetchHarness({ initialClaimState: 'claimed' });
    const script = '#!/bin/sh\necho ok\n';
    const sha = createHash('sha256').update(script).digest('hex');
    const fallbackFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:43751') || url.endsWith('/api/qr-auth/confirm')) {
        return harness.fetchMock(input, init);
      }
      if (url === 'https://im.example/api/auth/user/me') {
        return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
      }
      if (url === 'https://im.example/api/enroll/v2/ticket') {
        return new Response(JSON.stringify({ installCode: '01ABCD2345EF', installScriptSha256: sha }), { status: 200 });
      }
      if (url === 'https://im.example/i/01ABCD2345EF') {
        return new Response(script, { status: 200 });
      }
      return new Response('', { status: 404 });
    });
    const runCommand = vi.fn(async () => {});
    const ctrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      fetchImpl: fallbackFetch as unknown as typeof fetch,
      runCommand,
    }));

    expect(await ctrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'already_claimed', nodeId: '1234567890' });
    expect(harness.calls.some((c) => c.url.includes('/api/action'))).toBe(false);
    expect(harness.calls.some((c) => c.url.includes('/api/qr-auth/confirm'))).toBe(false);

    // Second auto-claim check on same origin+nodeId is deduplicated without hitting local panel again.
    const countBefore = harness.calls.length;
    expect(await ctrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'already_claimed', nodeId: '1234567890' });
    expect(harness.calls.length).toBe(countBefore);

    // Manual install still falls back cleanly to elevated reinstall path.
    const manualRes = await ctrl.installThisComputer();
    expect(manualRes).toEqual({ ok: true, nodeId: '1234567890', localBoundServerId: 'srv-local-host' });
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('skips auto-claim on foreign-server or absent identity, rejects cross-origin qrUrl, enforces cooldown, and aborts on origin change', async () => {
    const dir = makeTempDir('pc-app-claim-boundaries-');
    const idPath = join(dir, 'public-identity.json');
    let trustedOrigin: string | null = 'https://im.example';

    // 1. Foreign-server identity -> silent not_applicable, zero fetches.
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://other.example' }));
    const foreignHarness = makeLocalPanelFetchHarness();
    const foreignCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      getCurrentTrustedOrigin: () => trustedOrigin,
      fetchImpl: foreignHarness.fetchMock as unknown as typeof fetch,
    }));
    expect(await foreignCtrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'not_applicable', nodeId: null });
    expect(foreignHarness.calls).toHaveLength(0);

    // 2. Cross-origin qrUrl -> fail-closed, NEVER calls /api/qr-auth/confirm.
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));
    let nowMs = 1_000;
    const ssrfHarness = makeLocalPanelFetchHarness({
      qrUrlOverride: 'https://evil.example/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd',
    });
    const ssrfCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      fetchImpl: ssrfHarness.fetchMock as unknown as typeof fetch,
      autoClaimCooldownMs: 60_000,
      now: () => nowMs,
    }));
    expect(await ssrfCtrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'failed', nodeId: '1234567890' });
    expect(ssrfHarness.calls.some((c) => c.url.includes('/api/qr-auth/confirm'))).toBe(false);
    // Repeated trigger within cooldown is skipped cleanly without spamming local panel.
    const callsBeforeCooldown = ssrfHarness.calls.length;
    expect(await ssrfCtrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'cooldown', nodeId: '1234567890' });
    expect(ssrfHarness.calls.length).toBe(callsBeforeCooldown);
    // Resetting cooldown (or advancing past cooldown) allows retry.
    nowMs += 61_000;
    await ssrfCtrl.tryAutoClaimLocalNode();
    expect(ssrfHarness.calls.length).toBeGreaterThan(callsBeforeCooldown);

    // 3. Unreachable local panel -> silent local_panel_unreachable; active remote session 409 -> blocked_during_remote_session.
    const offlineHarness = makeLocalPanelFetchHarness({ panelReachable: false });
    const offlineCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      fetchImpl: offlineHarness.fetchMock as unknown as typeof fetch,
    }));
    expect(await offlineCtrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'local_panel_unreachable', nodeId: '1234567890' });

    const busyHarness = makeLocalPanelFetchHarness({
      actionStatus: 409,
      actionBody: { ok: false, error: 'qr_claim_blocked_during_remote_session' },
    });
    const busyCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      fetchImpl: busyHarness.fetchMock as unknown as typeof fetch,
    }));
    expect(await busyCtrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'blocked_during_remote_session', nodeId: '1234567890' });

    // 4. Origin switch / invalidateOriginContext mid-flight aborts before /api/qr-auth/confirm.
    let switched = false;
    let raceCtrl!: ReturnType<typeof createPcAppLocalNodeController>;
    const raceHarness = makeLocalPanelFetchHarness({
      onBeforeState: () => {
        if (!switched) {
          switched = true;
          trustedOrigin = 'https://switched.example';
          raceCtrl.invalidateOriginContext();
        }
      },
    });
    raceCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      getCurrentTrustedOrigin: () => trustedOrigin,
      fetchImpl: raceHarness.fetchMock as unknown as typeof fetch,
    }));
    trustedOrigin = 'https://im.example';
    expect(await raceCtrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'untrusted_origin', nodeId: '1234567890' });
    expect(raceHarness.calls.some((c) => c.url.includes('/api/qr-auth/confirm'))).toBe(false);
  });

  it('aborts in-flight claim on mid-flight logout or same-origin account switch and confirms only with the latest session', async () => {
    // 1. Mid-flight logout during suspended local panel /api/state must never send confirm.
    const logoutDir = makeTempDir('pc-app-midflight-logout-');
    const logoutIdPath = join(logoutDir, 'public-identity.json');
    writeFileSync(logoutIdPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));

    let logoutCookies: { sessionValue: string | null; csrfValue: string | null } = {
      sessionValue: 'sess-user-A',
      csrfValue: 'csrf-user-A',
    };
    let releaseLogoutState!: () => void;
    const logoutStateGate = new Promise<void>((resolve) => { releaseLogoutState = resolve; });
    const logoutFetchCalls: string[] = [];
    const logoutFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      logoutFetchCalls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === 'http://127.0.0.1:43751/') {
        const res = new Response('<script>var B={"csrf":"local-csrf"};</script>', {
          status: 200,
          headers: { 'set-cookie': 'aidesk-local-session=local-sess; HttpOnly' },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/state') {
        await logoutStateGate;
        const res = new Response(JSON.stringify({ publicNodeId: '1234567890', claimState: 'unclaimed' }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/action') {
        const res = new Response(JSON.stringify({
          ok: true,
          qrClaim: { qrUrl: 'https://im.example/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd' },
        }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'https://im.example/api/qr-auth/confirm') {
        const res = new Response(JSON.stringify({ ok: true }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      return new Response('', { status: 404 });
    });

    const logoutCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [logoutIdPath],
      getSessionCookies: async () => logoutCookies,
      fetchImpl: logoutFetch as unknown as typeof fetch,
    }));
    const logoutRun = logoutCtrl.tryAutoClaimLocalNode();
    await vi.waitFor(() => {
      expect(logoutFetchCalls).toContain('GET http://127.0.0.1:43751/api/state');
    });
    // Simulate silent cookie clear (even without notifyAuthSessionEnded) while /api/state hangs.
    logoutCookies = { sessionValue: null, csrfValue: null };
    releaseLogoutState();
    expect(await logoutRun).toEqual({ outcome: 'untrusted_origin', nodeId: '1234567890' });
    expect(logoutFetchCalls.some((c) => c.includes('/api/qr-auth/confirm'))).toBe(false);

    // 2. Mid-flight same-origin account switch (User A -> User B) while /api/action hangs:
    //    User A's in-flight claim must abort before confirm, and User B's queued claim confirms with User B's cookies.
    const switchDir = makeTempDir('pc-app-midflight-acct-');
    const switchIdPath = join(switchDir, 'public-identity.json');
    writeFileSync(switchIdPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));

    let activeCookies = { sessionValue: 'sess-user-A', csrfValue: 'csrf-user-A' };
    let claimState: 'unclaimed' | 'claimed' = 'unclaimed';
    let releaseAction!: () => void;
    let blockedOnce = false;
    const actionGate = new Promise<void>((resolve) => { releaseAction = resolve; });
    const confirmCookiesSeen: Array<{ cookie: string | null; csrf: string | null }> = [];
    const switchFetchCalls: string[] = [];

    const switchFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      switchFetchCalls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === 'http://127.0.0.1:43751/') {
        const res = new Response('<script>var B={"csrf":"local-csrf"};</script>', {
          status: 200,
          headers: { 'set-cookie': 'aidesk-local-session=local-sess; HttpOnly' },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/state') {
        const res = new Response(JSON.stringify({ publicNodeId: '1234567890', claimState }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/action') {
        if (!blockedOnce) {
          blockedOnce = true;
          await actionGate;
        }
        const res = new Response(JSON.stringify({
          ok: true,
          qrClaim: { qrUrl: 'https://im.example/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd' },
        }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'https://im.example/api/qr-auth/confirm') {
        confirmCookiesSeen.push({ cookie: headers.get('cookie'), csrf: headers.get('x-csrf-token') });
        claimState = 'claimed';
        const res = new Response(JSON.stringify({ ok: true }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      return new Response('', { status: 404 });
    });

    const switchCtrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [switchIdPath],
      getSessionCookies: async () => activeCookies,
      fetchImpl: switchFetch as unknown as typeof fetch,
    }));

    const runA = switchCtrl.tryAutoClaimLocalNode();
    await vi.waitFor(() => {
      expect(switchFetchCalls).toContain('POST http://127.0.0.1:43751/api/action');
    });

    // Switch account on same origin while User A's action is in flight.
    activeCookies = { sessionValue: 'sess-user-B', csrfValue: 'csrf-user-B' };
    switchCtrl.notifyAuthSessionCookieUpdated('https://im.example', 'sess-user-B');
    const runBTrigger = await switchCtrl.tryAutoClaimLocalNode();
    expect(runBTrigger).toEqual({ outcome: 'in_flight', nodeId: '1234567890' });

    releaseAction();
    expect(await runA).toEqual({ outcome: 'untrusted_origin', nodeId: '1234567890' });

    await vi.waitFor(() => {
      expect(confirmCookiesSeen).toHaveLength(1);
    });
    expect(confirmCookiesSeen).toEqual([
      { cookie: 'rcc_session=sess-user-B; rcc_csrf=csrf-user-B', csrf: 'csrf-user-B' },
    ]);
  });

  it('replays pending auto-claim for newly switched server after an older origin install or claim finishes', async () => {
    const dir = makeTempDir('pc-app-server-switch-replay-');
    const idPath = join(dir, 'public-identity.json');
    // Pre-deployed node belongs to Server B, while Server A is currently running installThisComputer.
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://server-b.example' }));

    let currentOrigin: string | null = 'https://server-a.example';
    let releaseServerAMe!: () => void;
    const serverAMeGate = new Promise<void>((resolve) => { releaseServerAMe = resolve; });
    const fetchCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === 'https://server-a.example/api/auth/user/me') {
        await serverAMeGate;
        const res = new Response(JSON.stringify({ id: 'usr_a' }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/') {
        const res = new Response('<script>var B={"csrf":"local-csrf"};</script>', {
          status: 200,
          headers: { 'set-cookie': 'aidesk-local-session=local-sess; HttpOnly' },
        });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/state') {
        const res = new Response(JSON.stringify({ publicNodeId: '1234567890', claimState: 'unclaimed' }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'http://127.0.0.1:43751/api/action') {
        const res = new Response(JSON.stringify({
          ok: true,
          qrClaim: { qrUrl: 'https://server-b.example/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd' },
        }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url === 'https://server-b.example/api/qr-auth/confirm') {
        const res = new Response(JSON.stringify({ ok: true }), { status: 200 });
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      return new Response('', { status: 404 });
    });

    const ctrl = createPcAppLocalNodeController(makeDeps({
      identityPaths: [idPath],
      getCurrentTrustedOrigin: () => currentOrigin,
      fetchImpl: fetchMock as unknown as typeof fetch,
    }));

    const installA = ctrl.installThisComputer();
    await vi.waitFor(() => {
      expect(fetchCalls).toContain('GET https://server-a.example/api/auth/user/me');
    });

    // Switch to Server B (already signed in) and trigger auto-claim BEFORE Server A's fetch settles.
    currentOrigin = 'https://server-b.example';
    ctrl.invalidateOriginContext();
    const triggerB = await ctrl.tryAutoClaimLocalNode();
    expect(triggerB).toEqual({ outcome: 'in_flight', nodeId: '1234567890' });

    // Server A finishes and releases lock -> Server B's pending auto-claim must replay automatically.
    releaseServerAMe();
    expect(await installA).toEqual({ ok: false, errorCode: 'untrusted_origin' });

    await vi.waitFor(() => {
      expect(fetchCalls).toContain('POST https://server-b.example/api/qr-auth/confirm');
    });
  });

  it('replays pending auto-claim for newly switched same-origin account after manual install fast-path suspends and aborts', async () => {
    for (const withNotify of [true, false] as const) {
      const dir = makeTempDir(`pc-app-manual-acct-switch-${withNotify ? 'notify' : 'silent'}-`);
      const idPath = join(dir, 'public-identity.json');
      writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));

      let activeCookies = { sessionValue: 'sess-user-A', csrfValue: 'csrf-user-A' };
      let claimState: 'unclaimed' | 'claimed' = 'unclaimed';
      let releaseAction!: () => void;
      let blockedOnce = false;
      const actionGate = new Promise<void>((resolve) => { releaseAction = resolve; });
      const confirmCookiesSeen: Array<{ cookie: string | null; csrf: string | null }> = [];
      const fetchCalls: string[] = [];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        fetchCalls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url === 'http://127.0.0.1:43751/') {
          const res = new Response('<script>var B={"csrf":"local-csrf"};</script>', {
            status: 200,
            headers: { 'set-cookie': 'aidesk-local-session=local-sess; HttpOnly' },
          });
          Object.defineProperty(res, 'url', { value: url });
          return res;
        }
        if (url === 'http://127.0.0.1:43751/api/state') {
          const res = new Response(JSON.stringify({ publicNodeId: '1234567890', claimState }), { status: 200 });
          Object.defineProperty(res, 'url', { value: url });
          return res;
        }
        if (url === 'http://127.0.0.1:43751/api/action') {
          if (!blockedOnce) {
            blockedOnce = true;
            await actionGate;
          }
          const res = new Response(JSON.stringify({
            ok: true,
            qrClaim: { qrUrl: 'https://im.example/qr-auth?s=0123456789abcdef01234567&t=secretTokenValue_1234567890abcd' },
          }), { status: 200 });
          Object.defineProperty(res, 'url', { value: url });
          return res;
        }
        if (url === 'https://im.example/api/qr-auth/confirm') {
          confirmCookiesSeen.push({ cookie: headers.get('cookie'), csrf: headers.get('x-csrf-token') });
          claimState = 'claimed';
          const res = new Response(JSON.stringify({ ok: true }), { status: 200 });
          Object.defineProperty(res, 'url', { value: url });
          return res;
        }
        return new Response('', { status: 404 });
      });

      const ctrl = createPcAppLocalNodeController(makeDeps({
        identityPaths: [idPath],
        getSessionCookies: async () => activeCookies,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }));

      const manualA = ctrl.installThisComputer();
      await vi.waitFor(() => {
        expect(fetchCalls).toContain('POST http://127.0.0.1:43751/api/action');
      });

      // Switch account on the same origin while manual fast-path claim is suspended.
      activeCookies = { sessionValue: 'sess-user-B', csrfValue: 'csrf-user-B' };
      if (withNotify) {
        ctrl.notifyAuthSessionCookieUpdated('https://im.example', 'sess-user-B');
      }
      expect(await ctrl.tryAutoClaimLocalNode()).toEqual({ outcome: 'in_flight', nodeId: '1234567890' });

      releaseAction();
      expect(await manualA).toEqual({ ok: false, errorCode: 'untrusted_origin' });

      await vi.waitFor(() => {
        expect(confirmCookiesSeen).toHaveLength(1);
      });
      expect(confirmCookiesSeen).toEqual([
        { cookie: 'rcc_session=sess-user-B; rcc_csrf=csrf-user-B', csrf: 'csrf-user-B' },
      ]);
    }
  });

  it('embeds WindowsBuiltInRole Administrator check before -Verb RunAs fallback in Windows launcher wrapper', async () => {
    const dir = makeTempDir('pc-app-localnode-win-admin-');
    const idPath = join(dir, 'public-identity.json');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        const installScriptSha256 = createHash('sha256').update('Invoke-ImcodesInstall -Code "01ABCD234500"').digest('hex');
        return new Response(JSON.stringify({ installCode: '01ABCD234500', installScriptSha256 }), { status: 200 });
      }
      if (url.endsWith('/i/01ABCD234500')) return new Response('Invoke-ImcodesInstall -Code "01ABCD234500"', { status: 200 });
      return new Response('', { status: 404 });
    });

    const wrapperCalls: string[] = [];
    const ctrl = createPcAppLocalNodeController(makeDeps({
      platform: 'win32',
      arch: 'x64',
      tempRoot: dir,
      identityPaths: [idPath],
      isRoot: () => false,
      fetchImpl: fetchMock as unknown as typeof fetch,
      runCommand: async (_file, args) => {
        const decoded = Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le');
        wrapperCalls.push(decoded);
        writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '9988776655', serverUrl: 'https://im.example' }));
      },
    }));

    expect(await ctrl.installThisComputer()).toEqual({
      ok: true,
      nodeId: '9988776655',
      localBoundServerId: 'srv-local-host',
    });
    expect(wrapperCalls[0]).toContain('WindowsBuiltInRole]::Administrator');
    expect(wrapperCalls[0]).toContain('IsInRole(');
    expect(wrapperCalls[0]).toContain('-Verb RunAs -WindowStyle Hidden -PassThru -Wait');
  });

  it('returns install_failed after cross-server rebind polling completes if identity still points to the old server', async () => {
    const dir = makeTempDir('pc-app-localnode-rebind-stale-');
    const idPath = join(dir, 'public-identity.json');
    writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://other.example' }));

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        const installScriptSha256 = createHash('sha256').update('#!/bin/sh\necho done\n').digest('hex');
        return new Response(JSON.stringify({ installCode: '01ABCD239999', installScriptSha256 }), { status: 200 });
      }
      if (url.endsWith('/i/01ABCD239999')) return new Response('#!/bin/sh\necho done\n', { status: 200 });
      return new Response('', { status: 404 });
    });

    const ctrl = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: dir,
      identityPaths: [idPath],
      isRoot: () => true,
      fetchImpl: fetchMock as unknown as typeof fetch,
      runCommand: async () => {
        // Simulates installer returning 0 without updating public-identity.json to https://im.example
      },
    }));

    expect(await ctrl.installThisComputer()).toEqual({ ok: false, errorCode: 'install_failed' });
  });

  it('returns install_failed on cross-server rebind when old identity disappears or corrupts, and succeeds on delayed disk write', async () => {
    const installScript = '#!/bin/sh\necho done\n';
    const installScriptSha256 = createHash('sha256').update(installScript).digest('hex');
    const makeRebindFetch = () => vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/user/me')) return new Response(JSON.stringify({ id: 'usr_1' }), { status: 200 });
      if (url.endsWith('/api/enroll/v2/ticket')) {
        return new Response(JSON.stringify({ installCode: '01ABCD239998', installScriptSha256 }), { status: 200 });
      }
      if (url.endsWith('/i/01ABCD239998')) return new Response(installScript, { status: 200 });
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    // 1. Old identity disappears during rebind and new identity is never written before poll timeout.
    const dirMissing = makeTempDir('pc-app-localnode-rebind-deleted-');
    const idMissing = join(dirMissing, 'public-identity.json');
    writeFileSync(idMissing, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://other.example' }));
    const ctrlMissing = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: dirMissing,
      identityPaths: [idMissing],
      isRoot: () => true,
      fetchImpl: makeRebindFetch(),
      runCommand: async () => {
        rmSync(idMissing, { force: true });
      },
    }));
    expect(await ctrlMissing.installThisComputer()).toEqual({ ok: false, errorCode: 'install_failed' });

    // 2. Identity file on disk becomes corrupt JSON during rebind.
    const dirCorrupt = makeTempDir('pc-app-localnode-rebind-corrupt-');
    const idCorrupt = join(dirCorrupt, 'public-identity.json');
    writeFileSync(idCorrupt, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://other.example' }));
    const ctrlCorrupt = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: dirCorrupt,
      identityPaths: [idCorrupt],
      isRoot: () => true,
      fetchImpl: makeRebindFetch(),
      runCommand: async () => {
        writeFileSync(idCorrupt, '{corrupt-json');
      },
    }));
    expect(await ctrlCorrupt.installThisComputer()).toEqual({ ok: false, errorCode: 'install_failed' });

    // 3. Delayed disk write succeeds within poll attempts when targeting initiatedOrigin.
    const dirDelayed = makeTempDir('pc-app-localnode-rebind-delayed-');
    const idDelayed = join(dirDelayed, 'public-identity.json');
    writeFileSync(idDelayed, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://other.example' }));
    const ctrlDelayed = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      tempRoot: dirDelayed,
      identityPaths: [idDelayed],
      isRoot: () => true,
      pollAttempts: 4,
      pollIntervalMs: 15,
      fetchImpl: makeRebindFetch(),
      runCommand: async () => {
        setTimeout(() => {
          writeFileSync(idDelayed, JSON.stringify({ version: 1, nodeId: '7777666655', serverUrl: 'https://im.example' }));
        }, 12);
      },
    }));
    expect(await ctrlDelayed.installThisComputer()).toEqual({
      ok: true,
      nodeId: '7777666655',
      localBoundServerId: 'srv-local-host',
    });
  });

  it('triggers macOS permission onboarding once on zero-elevation auto-claim transition to claimed, and skips on already_claimed, IMCODES_HOME, non-darwin, or errors', async () => {
    const runScenario = async (opts: {
      platform: NodeJS.Platform;
      imcodesHome?: string;
      onboardingThrows?: boolean;
      initialClaimState?: 'unclaimed' | 'claimed';
      confirmStatus?: number;
      confirmBody?: Record<string, unknown>;
      callTwice?: boolean;
    }) => {
      const dir = makeTempDir('pc-app-localnode-autoclaim-onboard-');
      const idPath = join(dir, 'public-identity.json');
      writeFileSync(idPath, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }));
      let onboardingCalls = 0;
      const harness = makeLocalPanelFetchHarness({
        origin: 'https://im.example',
        nodeId: '1234567890',
        initialClaimState: opts.initialClaimState ?? 'unclaimed',
        confirmStatus: opts.confirmStatus,
        confirmBody: opts.confirmBody,
      });
      const ctrl = createPcAppLocalNodeController(makeDeps({
        platform: opts.platform,
        arch: 'arm64',
        tempRoot: dir,
        identityPaths: [idPath],
        env: opts.imcodesHome ? { IMCODES_HOME: opts.imcodesHome } : {},
        localPanelOrigin: 'http://127.0.0.1:43751',
        fetchImpl: harness.fetchMock as unknown as typeof fetch,
        runCommand: async () => {},
        openMacosPermissionOnboarding: async () => {
          onboardingCalls += 1;
          if (opts.onboardingThrows) throw new Error('onboarding failed');
        },
      }));
      const first = await ctrl.tryAutoClaimLocalNode();
      const second = opts.callTwice ? await ctrl.tryAutoClaimLocalNode() : null;
      return { first, second, onboardingCalls };
    };

    // 1. Fresh claim on darwin fires onboarding once; repeated call returns already_claimed and does NOT fire again.
    const freshDarwin = await runScenario({ platform: 'darwin', callTwice: true });
    expect(freshDarwin.first).toEqual({ outcome: 'claimed', nodeId: '1234567890' });
    expect(freshDarwin.second).toEqual({ outcome: 'already_claimed', nodeId: '1234567890' });
    expect(freshDarwin.onboardingCalls).toBe(1);

    // 2. Onboarding error never fails claim result.
    const throwingOnboarding = await runScenario({ platform: 'darwin', onboardingThrows: true });
    expect(throwingOnboarding.first).toEqual({ outcome: 'claimed', nodeId: '1234567890' });
    expect(throwingOnboarding.onboardingCalls).toBe(1);

    // 3. IMCODES_HOME-scoped run skips onboarding.
    const scoped = await runScenario({ platform: 'darwin', imcodesHome: '/tmp/scoped-imcodes-home' });
    expect(scoped.first).toEqual({ outcome: 'claimed', nodeId: '1234567890' });
    expect(scoped.onboardingCalls).toBe(0);

    // 4. Non-darwin platform skips onboarding.
    const winClaim = await runScenario({ platform: 'win32' });
    expect(winClaim.first).toEqual({ outcome: 'claimed', nodeId: '1234567890' });
    expect(winClaim.onboardingCalls).toBe(0);

    // 5. already_claimed (409) and failed claim (500) never trigger onboarding.
    const alreadyClaimed = await runScenario({ platform: 'darwin', initialClaimState: 'claimed' });
    expect(alreadyClaimed.first).toEqual({ outcome: 'already_claimed', nodeId: '1234567890' });
    expect(alreadyClaimed.onboardingCalls).toBe(0);

    const failedClaim = await runScenario({ platform: 'darwin', confirmStatus: 500 });
    expect(failedClaim.first).toEqual({ outcome: 'failed', nodeId: '1234567890' });
    expect(failedClaim.onboardingCalls).toBe(0);
  });

  it('emits PC_APP_LOCAL_NODE_CHANNELS.changed with fresh localBoundServerId after bind --skip-controlled-node even when nodeId stays null', async () => {
    const dir = makeTempDir('pc-app-localnode-bind-');
    const imcodesHome = join(dir, 'imcodes-home');
    mkdirSync(imcodesHome, { recursive: true });
    const fakeBin = join(dir, 'imcodes');
    writeFileSync(fakeBin, '');
    const idPath = join(dir, 'public-identity.json');
    let activeOrigin: string | null = 'https://im.example';
    const sendToRenderer = vi.fn();

    let localNodeRef: ReturnType<typeof createPcAppLocalNodeController> | null = null;
    const bind = new BindCoordinator({
      platform: 'linux',
      imcodesHome,
      imcodesBinPath: fakeBin,
      getCurrentTrustedOrigin: () => activeOrigin,
      onDidNavigateTrustedOrigin: () => () => {},
      showMessageBox: async () => ({ response: 0 }),
      showNotification: () => {},
      onStateChanged: (event) => {
        localNodeRef?.notifyChanged(event?.reason === 'bind' ? { changeReason: 'bind' } : undefined);
      },
      runCli: async (_cmd, args) => {
        expect(args).toContain('--skip-controlled-node');
        writeFileSync(
          join(imcodesHome, 'server.json'),
          JSON.stringify({
            serverId: '  srv-fresh-pc  ',
            token: 'tok-test',
            workerUrl: 'HTTPS://IM.EXAMPLE:443/',
            serverName: 'fresh-pc',
            boundAt: Date.now(),
          }),
        );
        return { status: 0, signal: null, stdout: '', stderr: '', timedOut: false };
      },
    });

    const controller = createPcAppLocalNodeController(makeDeps({
      platform: 'linux',
      arch: 'x64',
      identityPaths: [idPath],
      getCurrentTrustedOrigin: () => activeOrigin,
      getLocalBoundServerId: (origin) => bind.getBoundServerIdForOrigin(origin),
      sendToRenderer,
    }));
    localNodeRef = controller;

    // Before bind: both nodeId and localBoundServerId are null.
    expect(controller.getStatus()).toMatchObject({
      currentOrigin: 'https://im.example',
      nodeId: null,
      localBoundServerId: null,
    });

    // Simulate successful `imcodes bind ... --skip-controlled-node` writing server.json & firing onStateChanged().
    const bindResult = await (bind as unknown as {
      runCli: NonNullable<ConstructorParameters<typeof BindCoordinator>[0]['runCli']>;
    }).runCli(fakeBin, ['bind', 'https://im.example/bind/key', 'fresh-pc', '--skip-controlled-node'], {
      env: {},
      timeoutMs: 5000,
      platform: 'linux',
    });
    expect(bindResult.status).toBe(0);
    // Invoke onStateChanged with { reason: 'bind' } directly as bind.ts:1766 does after status === 0.
    (bind as unknown as { deps: { onStateChanged?: (event?: { reason?: 'bind' }) => void } }).deps.onStateChanged?.({ reason: 'bind' });

    expect(sendToRenderer).toHaveBeenCalledTimes(1);
    expect(sendToRenderer).toHaveBeenCalledWith(
      PC_APP_LOCAL_NODE_CHANNELS.changed,
      expect.objectContaining({
        currentOrigin: 'https://im.example',
        nodeId: null,
        localBoundServerId: 'srv-fresh-pc',
        changeReason: 'bind',
      }),
    );
    // Regular getStatus() snapshots must not carry the one-shot event reason.
    expect(controller.getStatus().changeReason).toBeUndefined();

    // Different origin must NOT expose the bound serverId from https://im.example.
    activeOrigin = 'https://other.example';
    controller.notifyChanged();
    expect(sendToRenderer).toHaveBeenLastCalledWith(
      PC_APP_LOCAL_NODE_CHANNELS.changed,
      expect.objectContaining({
        currentOrigin: 'https://other.example',
        nodeId: null,
        localBoundServerId: null,
      }),
    );

    // Whitespace-only bound serverId from deps is normalized to null.
    const blankCtrl = createPcAppLocalNodeController(makeDeps({
      getCurrentTrustedOrigin: () => 'https://im.example',
      getLocalBoundServerId: () => '   ',
    }));
    expect(blankCtrl.getStatus().localBoundServerId).toBeNull();
  });
});
