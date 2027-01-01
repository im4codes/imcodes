import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  attachWindowSecurityGuards,
  type DisplayMediaCallbackStreams,
  type DisplayMediaRequestDetailsLike,
  type DisplayMediaSourceLike,
  type WindowOpenHandlerResult,
} from '../src/security.js';

class MockWebContents extends EventEmitter {
  url: string;
  mainFrame: { url: string; top?: unknown };
  destroyed = false;
  windowOpenHandler: ((details: { url: string }) => WindowOpenHandlerResult) | null = null;
  session: MockSession;

  constructor(session: MockSession, url: string) {
    super();
    this.session = session;
    this.url = url;
    this.mainFrame = { url };
    this.mainFrame.top = this.mainFrame;
  }

  getURL(): string {
    return this.url;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  setWindowOpenHandler(handler: (details: { url: string }) => WindowOpenHandlerResult): void {
    this.windowOpenHandler = handler;
  }
}

class MockSession extends EventEmitter {
  displayMediaHandler:
    | ((request: DisplayMediaRequestDetailsLike, callback: (streams: DisplayMediaCallbackStreams) => void) => void)
    | null = null;
  permissionRequestHandler:
    | ((wc: unknown, permission: string, callback: (granted: boolean) => void, details?: { requestingUrl?: string }) => void)
    | null = null;
  permissionCheckHandler:
    | ((wc: unknown, permission: string, requestingOrigin: string) => boolean)
    | null = null;

  setPermissionRequestHandler(
    handler: (wc: unknown, permission: string, callback: (granted: boolean) => void, details?: { requestingUrl?: string }) => void,
  ): void {
    this.permissionRequestHandler = handler;
  }

  setPermissionCheckHandler(
    handler: (wc: unknown, permission: string, requestingOrigin: string) => boolean,
  ): void {
    this.permissionCheckHandler = handler;
  }

  setDisplayMediaRequestHandler(
    handler: (request: DisplayMediaRequestDetailsLike, callback: (streams: DisplayMediaCallbackStreams) => void) => void,
  ): void {
    this.displayMediaHandler = handler;
  }
}

function setupGuard(opts: {
  activeOrigin?: string | null;
  trustedOrigins?: string[];
  sources?: DisplayMediaSourceLike[] | (() => Promise<DisplayMediaSourceLike[]>);
  getPrimaryDisplayId?: () => string | null;
}) {
  const session = new MockSession();
  const wc = new MockWebContents(session, 'https://im.codes/app');
  let activeOrigin = opts.activeOrigin === undefined ? 'https://im.codes' : opts.activeOrigin;
  const trustedOrigins = new Set(opts.trustedOrigins ?? ['https://im.codes']);
  const getDisplayMediaSources = typeof opts.sources === 'function'
    ? opts.sources
    : vi.fn(async () => opts.sources ?? [{ id: 'screen:0:0', name: 'Entire Screen' }]);

  attachWindowSecurityGuards({
    webContents: wc,
    session,
    getActiveOrigin: () => activeOrigin,
    getTrustedOrigins: () => trustedOrigins,
    getCurrentTrustedOrigin: () => (activeOrigin && trustedOrigins.has(activeOrigin) ? activeOrigin : null),
    openExternal: () => {},
    promptSavePathSync: () => null,
    getDisplayMediaSources,
    getPrimaryDisplayId: opts.getPrimaryDisplayId,
  });

  const invoke = (request: DisplayMediaRequestDetailsLike) =>
    new Promise<DisplayMediaCallbackStreams>((resolve) => {
      if (!session.displayMediaHandler) throw new Error('handler not registered');
      session.displayMediaHandler(request, resolve);
    });

  const checkPerm = (targetWc: unknown, permission: string, origin: string) =>
    session.permissionCheckHandler ? session.permissionCheckHandler(targetWc, permission, origin) : false;

  const requestPerm = (targetWc: unknown, permission: string, requestingUrl: string) =>
    new Promise<boolean>((resolve) => {
      if (!session.permissionRequestHandler) throw new Error('perm handler not registered');
      session.permissionRequestHandler(targetWc, permission, resolve, { requestingUrl });
    });

  return {
    session,
    wc,
    invoke,
    checkPerm,
    requestPerm,
    setActiveOrigin: (next: string | null) => { activeOrigin = next; },
    getDisplayMediaSources,
  };
}

describe('PC App setDisplayMediaRequestHandler security guard', () => {
  it('grants primary screen source for trusted mainFrame origin', async () => {
    const { wc, invoke, getDisplayMediaSources } = setupGuard({});
    const result = await invoke({
      frame: wc.mainFrame,
      securityOrigin: 'https://im.codes',
      videoRequested: true,
      audioRequested: false,
    });
    expect(result).toEqual({ video: { id: 'screen:0:0', name: 'Entire Screen' } });
    expect(getDisplayMediaSources).toHaveBeenCalledTimes(1);
  });

  it('denies untrusted origins and missing origin metadata', async () => {
    const { wc, invoke, getDisplayMediaSources } = setupGuard({});
    expect(await invoke({
      frame: { url: 'https://evil.example/phish', top: { url: 'https://evil.example/phish' } },
      securityOrigin: 'https://evil.example',
      videoRequested: true,
    })).toEqual({});
    expect(await invoke({
      frame: wc.mainFrame,
      securityOrigin: 'https://evil.example',
      videoRequested: true,
    })).toEqual({});
    expect(await invoke({ frame: null, securityOrigin: '', videoRequested: true })).toEqual({});
    expect(getDisplayMediaSources).not.toHaveBeenCalled();
  });

  it('denies frames belonging to unallowed webContents even on matching origin', async () => {
    const { invoke, getDisplayMediaSources } = setupGuard({});
    const foreignFrame = { url: 'https://im.codes/app' };
    expect(await invoke({
      frame: { ...foreignFrame, top: foreignFrame },
      securityOrigin: 'https://im.codes',
      videoRequested: true,
    })).toEqual({});
    expect(getDisplayMediaSources).not.toHaveBeenCalled();
  });

  it('denies when no active trusted origin, videoRequested=false, empty sources, or capturer throws', async () => {
    const noTrust = setupGuard({ activeOrigin: null });
    expect(await noTrust.invoke({ frame: noTrust.wc.mainFrame, securityOrigin: 'https://im.codes', videoRequested: true })).toEqual({});

    const audioOnly = setupGuard({});
    expect(await audioOnly.invoke({ frame: audioOnly.wc.mainFrame, securityOrigin: 'https://im.codes', videoRequested: false })).toEqual({});

    const empty = setupGuard({ sources: [] });
    expect(await empty.invoke({ frame: empty.wc.mainFrame, securityOrigin: 'https://im.codes', videoRequested: true })).toEqual({});

    const failing = setupGuard({ sources: async () => { throw new Error('tcc denied'); } });
    expect(await failing.invoke({ frame: failing.wc.mainFrame, securityOrigin: 'https://im.codes', videoRequested: true })).toEqual({});
  });

  it('handles display-capture permission check and request strictly for trusted registered windows', async () => {
    const { wc, checkPerm, requestPerm, session } = setupGuard({});
    const foreignWc = new MockWebContents(session, 'https://im.codes/app');

    expect(checkPerm(wc, 'display-capture', 'https://im.codes')).toBe(true);
    expect(await requestPerm(wc, 'display-capture', 'https://im.codes/app')).toBe(true);

    // Untrusted origin denied.
    expect(checkPerm(wc, 'display-capture', 'https://evil.example')).toBe(false);
    expect(await requestPerm(wc, 'display-capture', 'https://evil.example/app')).toBe(false);

    // Unregistered webContents denied even on trusted origin.
    expect(checkPerm(foreignWc, 'display-capture', 'https://im.codes')).toBe(false);
    expect(await requestPerm(foreignWc, 'display-capture', 'https://im.codes/app')).toBe(false);

    // Destroyed webContents denied.
    wc.destroyed = true;
    expect(checkPerm(wc, 'display-capture', 'https://im.codes')).toBe(false);
    expect(await requestPerm(wc, 'display-capture', 'https://im.codes/app')).toBe(false);
  });

  it('re-verifies ownership after async getSources and selects primary display by display_id', async () => {
    let resolveSources: (s: DisplayMediaSourceLike[]) => void = () => {};
    const destroyedDuringAsync = setupGuard({
      sources: () => new Promise<DisplayMediaSourceLike[]>((resolve) => { resolveSources = resolve; }),
    });
    const pending = destroyedDuringAsync.invoke({
      frame: destroyedDuringAsync.wc.mainFrame,
      securityOrigin: 'https://im.codes',
      videoRequested: true,
    });
    destroyedDuringAsync.wc.destroyed = true;
    resolveSources([{ id: 'screen:0:0', name: 'Entire Screen', display_id: '1' }]);
    expect(await pending).toEqual({});

    const navigatedDuringAsync = setupGuard({
      sources: () => new Promise<DisplayMediaSourceLike[]>((resolve) => { resolveSources = resolve; }),
    });
    const pendingNav = navigatedDuringAsync.invoke({
      frame: navigatedDuringAsync.wc.mainFrame,
      securityOrigin: 'https://im.codes',
      videoRequested: true,
    });
    navigatedDuringAsync.wc.url = 'https://evil.example/';
    resolveSources([{ id: 'screen:0:0', name: 'Entire Screen', display_id: '1' }]);
    expect(await pendingNav).toEqual({});

    // Multi-monitor: primary display is at index 1.
    const multi = setupGuard({
      sources: [
        { id: 'screen:2:0', name: 'Secondary', display_id: '200' },
        { id: 'screen:1:0', name: 'Primary', display_id: '100' },
      ],
      getPrimaryDisplayId: () => '100',
    });
    const chosen = await multi.invoke({
      frame: multi.wc.mainFrame,
      securityOrigin: 'https://im.codes',
      videoRequested: true,
    });
    expect(chosen).toEqual({ video: { id: 'screen:1:0', name: 'Primary', display_id: '100' } });
  });
});
