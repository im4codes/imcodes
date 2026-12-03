import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PC_APP_LOCAL_NODE_CHANNELS,
  createPcAppLocalNodeController,
  type PcAppLocalNodeControllerDeps,
} from '../src/local-node-ipc.js';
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
          delivery: 'install_command',
          hostServerId: 'srv-local-host',
        });
        expect(headers.get('origin')).toBe('https://im.example');
        expect(headers.get('x-csrf-token')).toBeTruthy();
        expect(headers.get('x-imcodes-expected-user-id')).toBe('usr_123');
        return new Response(JSON.stringify({ installCode: '01ABCD2345EF' }), { status: 200 });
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
      if (url.endsWith('/api/enroll/v2/ticket')) return new Response(JSON.stringify({ installCode: '01ABCD2345EF' }), { status: 200 });
      if (url.endsWith('/i/01ABCD2345EF')) return new Response('Invoke-ImcodesInstall -Code "01ABCD2345EF"', { status: 200 });
      return new Response('', { status: 404 });
    });
    const runCommand = vi.fn(async (_file: string, args: readonly string[], _timeout: number, extraEnv?: Record<string, string>) => {
      const encoded = args[args.length - 1]!;
      const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
      expect(decoded).toContain('$env:IMCODES_NODE_INSTALL_SCRIPT');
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
});
