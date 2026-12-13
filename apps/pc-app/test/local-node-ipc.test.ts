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
});
