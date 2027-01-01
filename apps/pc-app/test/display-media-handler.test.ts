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

  setWindowOpenHandler(handler: (details: { url: string }) => WindowOpenHandlerResult): void {
    this.windowOpenHandler = handler;
  }
}

class MockSession extends EventEmitter {
  displayMediaHandler:
    | ((request: DisplayMediaRequestDetailsLike, callback: (streams: DisplayMediaCallbackStreams) => void) => void)
    | null = null;

  setPermissionRequestHandler(): void {}
  setPermissionCheckHandler(): void {}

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
}) {
  const session = new MockSession();
  const wc = new MockWebContents(session, 'https://im.codes/app');
  const activeOrigin = opts.activeOrigin === undefined ? 'https://im.codes' : opts.activeOrigin;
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
  });

  const invoke = (request: DisplayMediaRequestDetailsLike) =>
    new Promise<DisplayMediaCallbackStreams>((resolve) => {
      if (!session.displayMediaHandler) throw new Error('handler not registered');
      session.displayMediaHandler(request, resolve);
    });

  return { session, wc, invoke, getDisplayMediaSources };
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
});
