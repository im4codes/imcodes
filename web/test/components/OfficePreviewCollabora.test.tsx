/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _key),
    i18n: { language: 'en' },
  }),
}));

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?raw', () => ({
  default: '/* pdf worker source */',
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
}));

vi.mock('xlsx', () => ({
  read: () => ({ SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!ref': 'A1:B2' } } }),
  utils: { sheet_to_html: () => '' },
}));

function installResizeObserver(): void {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  });
}

describe('OfficePreview Collabora (WOPI) integration', () => {
  beforeEach(() => {
    installResizeObserver();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    installResizeObserver();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders hidden WOPI POST form with epoch-ms TTL, enforces strict origin/source binding, and fires Host_PostmessageReady / Document_Loaded once', { timeout: 15_000 }, async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const onOpened = vi.fn();
    const absTtlMs = Date.now() + 4 * 3600 * 1000;
    const configPayload = {
      enabled: true,
      engine: 'collabora',
      role: 'editor',
      allowDownload: true,
      canManageShare: true,
      isOwner: true,
      mode: 'edit',
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/cloud-docs/onlyoffice/file/doc_tok',
      fileType: 'docx',
      documentType: 'word',
      wopiSrc: 'https://im.example.com/api/wopi/files/cd_cdoc_123',
      wopiAccessToken: 'secret-wopi-jwt-token',
      wopiAccessTokenTtl: absTtlMs,
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Fcd_cdoc_123',
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/cloud-docs/cdoc_123/onlyoffice/config')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(configPayload),
          json: async () => configPayload,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const onOpenShare = vi.fn();

    const { getByTestId, queryByTestId, container } = render(
      <OfficePreview
        cloudDocId="cdoc_123"
        path="Report.docx"
        mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        onOpenShare={onOpenShare}
        onOnlyOfficeOpened={onOpened}
      />,
    );

    const iframe = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    const form = getByTestId('collabora-wopi-form') as HTMLFormElement;

    expect(iframe.getAttribute('src')).toBeNull();
    expect(form.action).toContain('https://im.example.com/collabora/browser/abc/cool.html');
    expect(form.action).not.toContain('secret-wopi-jwt-token');
    expect(form.method.toLowerCase()).toBe('post');
    expect(form.target).toBe(iframe.name);

    const tokenInput = form.querySelector('input[name="access_token"]') as HTMLInputElement;
    expect(tokenInput.value).toBe('secret-wopi-jwt-token');
    const ttlInput = form.querySelector('input[name="access_token_ttl"]') as HTMLInputElement;
    expect(ttlInput.value).toBe(String(absTtlMs));

    await waitFor(() => expect(submitSpy).toHaveBeenCalled());
    expect(document.head.querySelector('script[data-onlyoffice-src]')).toBeNull();
    expect(queryByTestId('onlyoffice-editor-holder')).toBeNull();

    expect(getByTestId('onlyoffice-toolbar')).toBeTruthy();
    expect(getByTestId('onlyoffice-mode-view')).toBeTruthy();
    expect(getByTestId('onlyoffice-mode-edit')).toBeTruthy();
    expect(getByTestId('onlyoffice-open-share')).toBeTruthy();
    expect(getByTestId('onlyoffice-download-link')).toBeTruthy();
    expect(getByTestId('onlyoffice-fullscreen-btn')).toBeTruthy();

    fireEvent.click(getByTestId('onlyoffice-open-share'));
    expect(onOpenShare).toHaveBeenCalledTimes(1);

    const fakePostMessage = vi.fn();
    const fakeFrameWindow = { postMessage: fakePostMessage } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: fakeFrameWindow,
    });
    fireEvent(iframe, new Event('load'));
    expect(fakePostMessage).toHaveBeenCalledWith(
      expect.stringContaining('"Host_PostmessageReady"'),
      'https://im.example.com',
    );

    // Reject empty origin, wrong origin, and missing/mismatched source window
    window.dispatchEvent(new MessageEvent('message', {
      origin: '',
      source: fakeFrameWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://evil.example.com',
      source: fakeFrameWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: null,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    expect(onOpened).not.toHaveBeenCalled();

    // Valid origin + exact iframe source fires Document_Loaded exactly once
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeFrameWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeFrameWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(onOpened).toHaveBeenCalledWith({ mode: 'edit', fileType: 'docx' });
    expect(container.querySelector('.office-preview-embedded')).toBeTruthy();
  });

  it('requests an editor save before releasing a dirty Collabora session on pagehide', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const operations: string[] = [];
    const onOpened = vi.fn();
    const config = {
      enabled: true, engine: 'collabora', role: 'editor', mode: 'edit', fileType: 'docx',
      editorSessionToken: 'signed-collabora-editor', wopiAccessToken: 'wopi-editor',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://im.example.com/collabora/cool.html?WOPISrc=test',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes('/onlyoffice/config')) return Response.json(config);
      if (String(input).includes('/editor-session/release')) {
        operations.push('release');
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { getByTestId, unmount } = render(
      <OfficePreview cloudDocId="cdoc_dirty" path="Draft.docx" initialMode="edit" onOnlyOfficeOpened={onOpened} />,
    );
    const iframe = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submit).toHaveBeenCalled());
    const frame = { postMessage: (payload: string) => operations.push(JSON.parse(payload).MessageId) } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: frame });
    for (const data of [
      { MessageId: 'Document_Loaded' },
      { MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } },
    ]) {
      window.dispatchEvent(new MessageEvent('message', { origin: 'https://im.example.com', source: frame, data }));
    }
    expect(onOpened).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('pagehide'));
    unmount();
    await waitFor(() => expect(operations).toEqual(['Action_Save', 'release']));
    const [, request] = fetchMock.mock.calls.find(([url]) => String(url).includes('/editor-session/release'))!;
    expect(request?.keepalive).toBe(true);
    expect(JSON.parse(String(request?.body))).toEqual({
      editorSessionToken: 'signed-collabora-editor', collaboraSaving: true,
    });
  });

  it('surfaces Collabora Failed/timeout/submit error into error/retry recovery flow and succeeds on retry', async () => {
    let shouldFailSubmit = true;
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {
      if (shouldFailSubmit) {
        throw new Error('form submit blocked');
      }
    });
    const onOpened = vi.fn();
    const configPayload = {
      enabled: true,
      engine: 'collabora',
      role: 'editor',
      allowDownload: true,
      mode: 'edit',
      publicUrl: 'https://collabora.cdn.example.com',
      fileType: 'pptx',
      documentType: 'slide',
      wopiSrc: 'http://server:19138/api/wopi/files/cd_cdoc_pptx',
      wopiAccessToken: 'tok_pptx',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://collabora.cdn.example.com/collabora/browser/abc/cool.html?WOPISrc=test',
    };

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(configPayload),
      json: async () => configPayload,
    })));

    const { default: OfficePreview, COLLABORA_LOAD_TIMEOUT_MS } = await import('../../src/components/OfficePreview.js');
    // Note: .pptx is not locally previewable, so failure enters onlyoffice-script-error UI
    const { getByTestId } = render(
      <OfficePreview cloudDocId="cdoc_pptx" path="Deck.pptx" mimeType="application/vnd.openxmlformats-officedocument.presentationml.presentation" onOnlyOfficeOpened={onOpened} />,
    );

    await waitFor(() => getByTestId('onlyoffice-script-error'));
    expect(getByTestId('onlyoffice-script-error').textContent).toContain('form submit blocked');

    // Retry with working submit -> renders iframe cleanly and handles App_LoadingStatus Failed
    shouldFailSubmit = false;
    fireEvent.click(getByTestId('onlyoffice-error-retry-btn'));

    const iframe = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));

    const fakeFrameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeFrameWindow });

    // Collabora signals Status=Failed from trusted origin -> transitions to error/retry UI
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://collabora.cdn.example.com',
      source: fakeFrameWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Failed' } }),
    }));
    await waitFor(() => getByTestId('onlyoffice-script-error'));
    expect(onOpened).not.toHaveBeenCalled();

    // Retry again under fake timers -> bounded load timeout expiring before Document_Loaded triggers error/retry UI
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(getByTestId('onlyoffice-error-retry-btn'));

    const iframe2 = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    const fakeFrameWin2 = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe2, 'contentWindow', { configurable: true, value: fakeFrameWin2 });
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(3));

    vi.advanceTimersByTime(COLLABORA_LOAD_TIMEOUT_MS + 50);
    vi.useRealTimers();
    await waitFor(() => getByTestId('onlyoffice-script-error'));
  });

  it('hides download button when allowDownload=false and hides edit toggle for Collabora PDF viewer', async () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        enabled: true,
        engine: 'collabora',
        role: 'editor',
        allowDownload: false,
        mode: 'view',
        publicUrl: 'https://im.example.com/collabora',
        fileType: 'pdf',
        documentType: 'pdf',
        wopiSrc: 'http://server:19138/api/wopi/files/sf_abc?serverId=s1',
        wopiAccessToken: 'tok_pdf',
        wopiAccessTokenTtl: Date.now() + 3600_000,
        collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=test',
      }),
      json: async () => ({
        enabled: true,
        engine: 'collabora',
        role: 'editor',
        allowDownload: false,
        mode: 'view',
        publicUrl: 'https://im.example.com/collabora',
        fileType: 'pdf',
        documentType: 'pdf',
        wopiSrc: 'http://server:19138/api/wopi/files/sf_abc?serverId=s1',
        wopiAccessToken: 'tok_pdf',
        wopiAccessTokenTtl: Date.now() + 3600_000,
        collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=test',
      }),
    })));

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { getByTestId, queryByTestId } = render(
      <OfficePreview serverId="s1" path="/docs/spec.pdf" mimeType="application/pdf" />,
    );

    await waitFor(() => getByTestId('collabora-wopi-iframe'));
    expect(queryByTestId('onlyoffice-mode-edit')).toBeNull();
    expect(queryByTestId('onlyoffice-download-link')).toBeNull();
  });

  it('skips ONLYOFFICE api.js preload when /api/onlyoffice/status reports engine=collabora', async () => {
    const {
      prewarmOnlyOfficeComponents,
      resetOnlyOfficePrewarm,
    } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });

    const appendSpy = vi.spyOn(document.head, 'appendChild');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/onlyoffice/status')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            enabled: true,
            engine: 'collabora',
            publicUrl: 'https://im.example.com/collabora',
          }),
          json: async () => ({
            enabled: true,
            engine: 'collabora',
            publicUrl: 'https://im.example.com/collabora',
          }),
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    await prewarmOnlyOfficeComponents();
    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('posts ui_defaults hidden input on mobile Collabora WOPI form, dispatches fit-width zoom & UIMode on Document_Loaded, and supports hideToolbarOnMobile', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q.includes('max-width: 768px'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    try {
      const configPayload = {
        enabled: true,
        engine: 'collabora',
        role: 'editor',
        allowDownload: true,
        mode: 'edit',
        publicUrl: 'https://im.example.com/collabora',
        fileType: 'docx',
        documentType: 'word',
        wopiSrc: 'https://im.example.com/api/wopi/files/cd_mobile_doc',
        wopiAccessToken: 'tok_mobile',
        wopiAccessTokenTtl: Date.now() + 3600_000,
        collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=test&imcodes_mobile=1',
        collaboraUiDefaults: 'UIMode=compact;TextRuler=false;TextSidebar=false;',
      };
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(configPayload)));

      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const controlsSpy = vi.fn();
      const { getByTestId, queryByTestId, unmount } = render(
        <OfficePreview
          cloudDocId="cd_mobile_doc"
          path="Mobile.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          initialMode="edit"
          hideToolbarOnMobile
          onEmbeddedControlsStateChange={controlsSpy}
        />,
      );

      const iframe = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
      const form = getByTestId('collabora-wopi-form') as HTMLFormElement;
      const uiDefaultsInput = form.querySelector('input[name="ui_defaults"]') as HTMLInputElement;
      expect(uiDefaultsInput).toBeTruthy();
      expect(uiDefaultsInput.value).toBe('UIMode=compact;TextRuler=false;TextSidebar=false;');

      // Toolbar suppressed on mobile when hosted inside unified CloudDocs header
      expect(queryByTestId('onlyoffice-toolbar')).toBeNull();
      await waitFor(() => expect(controlsSpy).toHaveBeenCalledWith(expect.objectContaining({
        canEdit: true,
        mode: 'edit',
        engine: 'collabora',
        isFullscreen: false,
        allowDownload: true,
        hasDownloadAction: true,
      })));

      await waitFor(() => expect(submitSpy).toHaveBeenCalled());
      const posted: Array<{ MessageId: string; Values?: Record<string, unknown> }> = [];
      const fakeFrameWindow = {
        postMessage: (msg: string) => {
          posted.push(JSON.parse(msg));
        },
      } as unknown as Window;
      Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeFrameWindow });

      // Counterexample for blank initial frame -> real Collabora frame load: every load + Frame_Ready sends Host_PostmessageReady
      fireEvent.load(iframe);
      fireEvent.load(iframe);
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: fakeFrameWindow,
        data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Frame_Ready' } }),
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: fakeFrameWindow,
        data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
      }));

      expect(posted.map((m) => m.MessageId)).toEqual([
        'Host_PostmessageReady',
        'Host_PostmessageReady',
        'Host_PostmessageReady',
        'Action_ChangeUIMode',
      ]);
      expect(posted[3]?.Values).toEqual({ Mode: 'classic' });
      expect(posted.some((m) => m.MessageId === 'Send_UNO_Command')).toBe(false);
      unmount();

      // Calc (.xlsx) on mobile does NOT auto-dispatch Writer Page-Width zoom
      const xlsxConfig = {
        ...configPayload,
        fileType: 'xlsx',
        documentType: 'cell',
        mode: 'view',
      };
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(xlsxConfig)));
      const calcView = render(
        <OfficePreview
          cloudDocId="cd_mobile_xlsx"
          path="Sheet.xlsx"
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        />,
      );
      const calcIframe = await waitFor(() => calcView.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
      await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));
      const calcPosted: Array<{ MessageId: string }> = [];
      const calcFrameWin = {
        postMessage: (msg: string) => { calcPosted.push(JSON.parse(msg)); },
      } as unknown as Window;
      Object.defineProperty(calcIframe, 'contentWindow', { configurable: true, value: calcFrameWin });
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: calcFrameWin,
        data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Frame_Ready' } }),
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: calcFrameWin,
        data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
      }));
      expect(calcPosted.map((m) => m.MessageId)).toEqual(['Host_PostmessageReady']);
      calcView.unmount();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('overrides Collabora window.mode to tablet+compact in branding-custom.js on mobile without touching desktop, and keeps mobile CSS overrides valid', () => {
    const brandingJs = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.js'), 'utf8');
    const brandingCss = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.css'), 'utf8');

    const runBrandingScript = (opts: {
      search: string;
      innerWidth: number;
      isSmallScreen: boolean;
      browserMobile: boolean;
      userCanWrite?: boolean;
      filePermission?: string;
      docLoaded?: boolean;
    }) => {
      const initVars = { dataset: {} as Record<string, string> };
      const addedClasses: string[] = [];
      let editClicked = 0;
      const mobileEditBtn = {
        style: { display: 'flex' },
        click: () => {
          editClicked++;
          (win.app as { map: { _permission: string } }).map._permission = 'edit';
        },
      };
      const linkHrefs = [
        '/browser/abc/device-mobile.css',
        '/browser/abc/branding-mobile.css',
      ];
      const fakeLinks = linkHrefs.map((href, idx) => ({
        getAttribute: () => linkHrefs[idx],
        setAttribute: (_k: string, val: string) => { linkHrefs[idx] = val; },
      }));
      const origSmall = () => opts.isSmallScreen;
      const origTablet = () => false;
      const origFormFactor = () => (opts.isSmallScreen ? 'mobile' : 'desktop');
      const win: Record<string, unknown> = {
        location: { search: opts.search },
        innerWidth: opts.innerWidth,
        screen: { width: opts.innerWidth },
        L: { Browser: { mobile: opts.browserMobile } },
        mode: {
          isSmallScreenDevice: origSmall,
          isTablet: origTablet,
          getDeviceFormFactor: origFormFactor,
        },
        prefs: { _localStorageCache: {} as Record<string, string> },
        app: {
          file: { permission: opts.filePermission ?? 'edit' },
          isReadOnly: () => opts.userCanWrite === false || opts.filePermission === 'readonly',
          map: {
            _docLoaded: opts.docLoaded ?? true,
            _permission: 'readonly',
            isReadOnlyMode() { return this._permission === 'readonly'; },
            wopi: { UserCanWrite: opts.userCanWrite ?? true, _appLoaded: opts.docLoaded ?? true },
          },
        },
      };
      const ctx = {
        window: win,
        URLSearchParams,
        setTimeout: (fn: () => void) => { fn(); return 1; },
        setInterval: () => 1,
        clearInterval: () => {},
        document: {
          getElementById: (id: string) => {
            if (id === 'initial-variables') return initVars;
            if (id === 'mobile-edit-button') return mobileEditBtn;
            return null;
          },
          querySelectorAll: (sel: string) => (sel === 'link[rel="stylesheet"]' ? fakeLinks : []),
          documentElement: { classList: { add: (cls: string) => addedClasses.push(cls) } },
        },
      };
      vm.runInNewContext(brandingJs, ctx);
      return {
        mode: win.mode as {
          isSmallScreenDevice: () => boolean;
          isTablet: () => boolean;
          getDeviceFormFactor: () => string;
        },
        lBrowserMobile: (win.L as { Browser: { mobile: boolean } }).Browser.mobile,
        deviceFormFactor: win.deviceFormFactor as string | undefined,
        userInterfaceMode: win.userInterfaceMode as string | undefined,
        uiDefaults: win.uiDefaults as Record<string, unknown> | undefined,
        prefsCache: (win.prefs as { _localStorageCache: Record<string, string> })._localStorageCache,
        linkHrefs,
        dataset: initVars.dataset,
        addedClasses,
        editClicked,
        finalPerm: (win.app as { map: { _permission: string } }).map._permission,
      };
    };

    // 1. Mobile phone edit session -> tablet+compact, links swapped, smartZoom+presentation ShowNavigator set, auto-edit clicks once
    const mobileRes = runBrandingScript({
      search: '?WOPISrc=test&permission=edit&imcodes_mobile=1',
      innerWidth: 390,
      isSmallScreen: true,
      browserMobile: true,
      userCanWrite: true,
      filePermission: 'edit',
    });
    expect(mobileRes.mode.isSmallScreenDevice()).toBe(false);
    expect(mobileRes.mode.isTablet()).toBe(true);
    expect(mobileRes.mode.getDeviceFormFactor()).toBe('tablet');
    expect(mobileRes.deviceFormFactor).toBe('tablet');
    expect(mobileRes.userInterfaceMode).toBe('classic');
    expect(mobileRes.lBrowserMobile).toBe(true);
    expect(mobileRes.dataset.userInterfaceMode).toBe('classic');
    expect(mobileRes.dataset.autoShowWelcome).toBe('false');
    expect(mobileRes.prefsCache.compactMode).toBe('true');
    expect(mobileRes.prefsCache.smartZoom).toBe('true');
    expect(mobileRes.prefsCache['presentation.ShowNavigator']).toBe('false');
    expect((mobileRes.uiDefaults?.presentation as { ShowNavigator?: string })?.ShowNavigator).toBe('false');
    expect(mobileRes.linkHrefs).toEqual(['/browser/abc/device-tablet.css', '/browser/abc/branding-tablet.css']);
    expect(mobileRes.addedClasses).toContain('imcodes-collabora-mobile');
    expect(mobileRes.editClicked).toBe(1);
    expect(mobileRes.finalPerm).toBe('edit');

    // 2. Mobile read-only (URL permission=readonly or UserCanWrite=false) -> NEVER clicks edit button
    const mobileRoParam = runBrandingScript({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      isSmallScreen: true,
      browserMobile: true,
      userCanWrite: false,
      filePermission: 'readonly',
    });
    expect(mobileRoParam.editClicked).toBe(0);
    expect(mobileRoParam.finalPerm).toBe('readonly');

    const mobileRoWopiOnly = runBrandingScript({
      search: '?WOPISrc=test&imcodes_mobile=1',
      innerWidth: 390,
      isSmallScreen: true,
      browserMobile: true,
      userCanWrite: false,
      filePermission: 'edit',
    });
    expect(mobileRoWopiOnly.editClicked).toBe(0);
    expect(mobileRoWopiOnly.finalPerm).toBe('readonly');

    const mobilePreDocLoaded = runBrandingScript({
      search: '?WOPISrc=test&permission=edit&imcodes_mobile=1',
      innerWidth: 390,
      isSmallScreen: true,
      browserMobile: true,
      userCanWrite: true,
      filePermission: 'edit',
      docLoaded: false,
    });
    expect(mobilePreDocLoaded.editClicked).toBe(0);
    expect(mobilePreDocLoaded.finalPerm).toBe('readonly');

    // 3. Desktop (1440px, no imcodes_mobile) -> leaves desktop Collabora mode & stylesheets untouched
    const desktopRes = runBrandingScript({
      search: '?WOPISrc=test',
      innerWidth: 1440,
      isSmallScreen: false,
      browserMobile: false,
    });
    expect(desktopRes.mode.isSmallScreenDevice()).toBe(false);
    expect(desktopRes.mode.isTablet()).toBe(false);
    expect(desktopRes.mode.getDeviceFormFactor()).toBe('desktop');
    expect(desktopRes.dataset.userInterfaceMode).toBeUndefined();
    expect(desktopRes.linkHrefs).toEqual(['/browser/abc/device-mobile.css', '/browser/abc/branding-mobile.css']);
    expect(desktopRes.addedClasses).toEqual([]);
    expect(desktopRes.editClicked).toBe(0);

    // 4. CSS mobile narrow-screen & slide-sorter rules stay scoped inside @media (max-width: 768px)
    const mobileCssIdx = brandingCss.indexOf('@media (max-width: 768px)');
    expect(mobileCssIdx).toBeGreaterThan(-1);
    const desktopCss = brandingCss.slice(0, mobileCssIdx);
    const mobileCss = brandingCss.slice(mobileCssIdx);
    expect(desktopCss).not.toContain('#toolbar-mobile-back');
    expect(desktopCss).not.toContain('#navigation-sidebar.visible');
    expect(mobileCss).toContain('#toolbar-mobile-back');
    expect(mobileCss).toContain('#toolbar-up');
    expect(mobileCss).toContain('overflow-x: auto');
    expect(mobileCss).toContain('#toolbar-down');
    expect(mobileCss).toContain('#navigation-sidebar.visible');
    expect(mobileCss).toContain('#slide-sorter');
  });

  it('keeps read-only mobile Collabora strictly non-editable and restores fullscreen toolbar with safe-area padding when toggled', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q.includes('max-width: 768px'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    try {
      const roConfig = {
        enabled: true,
        engine: 'collabora',
        role: 'viewer',
        allowDownload: false,
        mode: 'view',
        publicUrl: 'https://im.example.com/collabora',
        fileType: 'docx',
        documentType: 'word',
        wopiSrc: 'https://im.example.com/api/wopi/files/cd_ro_mobile',
        wopiAccessToken: 'tok_ro',
        wopiAccessTokenTtl: Date.now() + 3600_000,
        collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=test&permission=readonly&imcodes_mobile=1',
        collaboraUiDefaults: 'UIMode=compact;TextRuler=false;TextSidebar=false;',
      };
      const fetchSpy = vi.fn(async () => Response.json(roConfig));
      vi.stubGlobal('fetch', fetchSpy);

      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const controlsSpy = vi.fn();
      const handleRef: { current: { toggleFullscreen: () => void; fallbackLocal: () => void } | null } = { current: null };

      const { getByTestId, queryByTestId, unmount } = render(
        <OfficePreview
          cloudDocId="cd_ro_mobile"
          path="SharedReadOnly.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          readOnly
          hideToolbarOnMobile
          onEmbeddedControlsStateChange={controlsSpy}
          controlsHandleRef={handleRef}
        />,
      );

      const iframe = await waitFor(() => getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
      await waitFor(() => expect(submitSpy).toHaveBeenCalled());
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('mode=view');
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('mobile=1');
      await waitFor(() => expect(controlsSpy).toHaveBeenCalledWith(expect.objectContaining({
        canEdit: false,
        mode: 'view',
        isFullscreen: false,
      })));
      expect(queryByTestId('onlyoffice-toolbar')).toBeNull();

      const posted: Array<{ MessageId: string }> = [];
      const fakeWin = { postMessage: (msg: string) => { posted.push(JSON.parse(msg)); } } as unknown as Window;
      Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin });
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: fakeWin,
        data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Frame_Ready' } }),
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: fakeWin,
        data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
      }));
      expect(posted.map((m) => m.MessageId)).toEqual(['Host_PostmessageReady']);

      // Entering fullscreen restores toolbar with safe-area clearance & exit button while still blocking edit/download
      handleRef.current?.toggleFullscreen();
      const toolbar = await waitFor(() => getByTestId('onlyoffice-toolbar'));
      expect(toolbar).toBeTruthy();
      expect(queryByTestId('onlyoffice-mode-edit')).toBeNull();
      expect(queryByTestId('onlyoffice-download-link')).toBeNull();
      const wrapper = getByTestId('onlyoffice-embedded-wrapper') as HTMLElement;
      expect(wrapper.classList.contains('is-fullscreen')).toBe(true);
      expect(wrapper.style.paddingTop).toContain('--sat');
      expect(wrapper.style.paddingBottom).toContain('--sab');

      fireEvent.click(getByTestId('onlyoffice-fullscreen-btn'));
      await waitFor(() => expect(queryByTestId('onlyoffice-toolbar')).toBeNull());
      unmount();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('propagates server_file download metadata to mobile unified header controls and preserves toolbar if parent omits state callback', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({
        matches: q.includes('max-width: 768px'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    try {
      const serverFileConfig = {
        enabled: true,
        engine: 'collabora',
        role: 'editor',
        allowDownload: true,
        mode: 'view',
        publicUrl: 'https://im.example.com/collabora',
        fileType: 'docx',
        documentType: 'word',
        fileUrl: 'https://im.example.com/api/server/srv_1/file?path=%2Ftmp%2FSpec.docx',
        wopiSrc: 'https://im.example.com/api/wopi/files/srv_spec',
        wopiAccessToken: 'tok_srv',
        wopiAccessTokenTtl: Date.now() + 3600_000,
        collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=test&imcodes_mobile=1',
        collaboraUiDefaults: 'UIMode=compact;',
        config: {
          document: {
            title: 'Spec.docx',
            url: 'https://im.example.com/api/server/srv_1/file?path=%2Ftmp%2FSpec.docx',
          },
        },
      };
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(serverFileConfig)));

      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const controlsSpy = vi.fn();

      const withUnifiedHeader = render(
        <OfficePreview
          serverId="srv_1"
          path="/tmp/Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          hideToolbarOnMobile
          onEmbeddedControlsStateChange={controlsSpy}
        />,
      );
      await waitFor(() => expect(submitSpy).toHaveBeenCalled());
      expect(withUnifiedHeader.queryByTestId('onlyoffice-toolbar')).toBeNull();
      await waitFor(() => expect(controlsSpy).toHaveBeenCalledWith(expect.objectContaining({
        canEdit: true,
        mode: 'view',
        engine: 'collabora',
        allowDownload: true,
        downloadUrl: 'https://im.example.com/api/server/srv_1/file?path=%2Ftmp%2FSpec.docx',
        downloadFileName: 'Spec.docx',
        hasDownloadAction: false,
      })));
      withUnifiedHeader.unmount();

      // If parent passes hideToolbarOnMobile without onEmbeddedControlsStateChange, keep embedded toolbar so download isn't orphaned
      const standalone = render(
        <OfficePreview
          serverId="srv_1"
          path="/tmp/Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          hideToolbarOnMobile
        />,
      );
      await waitFor(() => expect(standalone.getByTestId('onlyoffice-toolbar')).toBeTruthy());
      const dlLink = standalone.getByTestId('onlyoffice-download-link') as HTMLAnchorElement;
      expect(dlLink.getAttribute('href')).toBe('https://im.example.com/api/server/srv_1/file?path=%2Ftmp%2FSpec.docx');
      standalone.unmount();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it('runs branding-pre.js before global.js cleanly, hides Collabora chrome in mobile readonly mode, toggles edit mode, and auto-fits mobile Writer page width once', () => {
    const brandingPreJs = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-pre.js'), 'utf8');
    const brandingJs = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.js'), 'utf8');
    const brandingCss = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.css'), 'utf8');

    // 1. branding-pre.js intercepts window.mode BEFORE global.js initializes BrowserProperties on mobile
    const runPreScript = (opts: { search: string; innerWidth: number; userAgent: string }) => {
      const classes = new Set<string>();
      const win: Record<string, unknown> = {
        location: { search: opts.search },
        innerWidth: opts.innerWidth,
        screen: { width: opts.innerWidth, height: 844 },
      };
      const ctx = {
        window: win,
        navigator: { userAgent: opts.userAgent },
        URLSearchParams,
        document: {
          documentElement: {
            classList: {
              add: (c: string) => classes.add(c),
              remove: (c: string) => classes.delete(c),
              contains: (c: string) => classes.has(c),
            },
          },
        },
      };
      vm.runInNewContext(brandingPreJs, ctx);
      // Simulate global.js assigning window.mode synchronously after branding-pre.js
      win.mode = {
        isSmallScreenDevice: () => true,
        isTablet: () => false,
        getDeviceFormFactor: () => 'mobile',
      };
      return {
        mode: win.mode as {
          isSmallScreenDevice: () => boolean;
          isTablet: () => boolean;
          getDeviceFormFactor: () => string;
        },
        classes: [...classes],
      };
    };

    const preMobileRo = runPreScript({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile',
    });
    expect(preMobileRo.mode.isSmallScreenDevice()).toBe(false);
    expect(preMobileRo.mode.isTablet()).toBe(true);
    expect(preMobileRo.mode.getDeviceFormFactor()).toBe('tablet');
    expect(preMobileRo.classes).toContain('imcodes-collabora-mobile');
    expect(preMobileRo.classes).toContain('imcodes-collabora-readonly');

    // Desktop untouched by branding-pre.js
    const preDesktop = runPreScript({
      search: '?WOPISrc=test',
      innerWidth: 1440,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0',
    });
    expect(preDesktop.mode.isSmallScreenDevice()).toBe(true); // global.js object left unmodified
    expect(preDesktop.mode.getDeviceFormFactor()).toBe('mobile');
    expect(preDesktop.classes).toEqual([]);

    // 2. CSS mobile readonly chrome hiding stays inside @media (max-width: 768px) and desktop CSS stays clean
    const mobileCssIdx = brandingCss.indexOf('@media (max-width: 768px)');
    expect(mobileCssIdx).toBeGreaterThan(-1);
    const desktopCss = brandingCss.slice(0, mobileCssIdx);
    const mobileCss = brandingCss.slice(mobileCssIdx);
    expect(desktopCss).not.toContain('imcodes-collabora-readonly');
    expect(mobileCss).toContain('html.imcodes-collabora-mobile.imcodes-collabora-readonly #toolbar-wrapper');
    expect(mobileCss).toContain('html.imcodes-collabora-mobile.imcodes-collabora-readonly nav.main-nav');
    expect(mobileCss).toContain('html.imcodes-collabora-mobile.imcodes-collabora-readonly #toolbar-down');
    expect(mobileCss).toContain('html.imcodes-collabora-mobile.imcodes-collabora-readonly #document-container');

    // 3. branding-custom.js runtime readonly toggling + mobile Writer initial fit-width zoom vs Calc/Impress/desktop/pinch
    const runFullScript = (opts: {
      search: string;
      innerWidth: number;
      browserMobile: boolean;
      docType: 'text' | 'spreadsheet' | 'presentation';
      initialZoom?: number;
      availW?: number;
      pagesW?: number;
      userChoseView?: boolean;
      triggerTwoFingerPinchBeforeTimeout?: boolean;
    }) => {
      const classes = new Set<string>();
      const eventHandlers = new Map<string, Array<(ev: unknown) => void>>();
      const mapHandlers = new Map<string, Array<(ev: unknown) => void>>();
      const docListeners = new Map<string, Array<(ev: unknown) => void>>();
      const appliedZooms: number[] = [];
      const setZoomCalls: number[] = [];
      const scheduledTimers: Array<() => void> = [];
      let currentZoom = opts.initialZoom ?? 6;

      const win: Record<string, unknown> = {
        location: { search: opts.search, origin: 'https://im.example.com' },
        innerWidth: opts.innerWidth,
        screen: { width: opts.innerWidth },
        L: { Browser: { mobile: opts.browserMobile } },
        mode: {
          isSmallScreenDevice: () => opts.browserMobile && opts.innerWidth <= 768,
          isTablet: () => false,
          getDeviceFormFactor: () => (opts.browserMobile && opts.innerWidth <= 768 ? 'mobile' : 'desktop'),
        },
        prefs: { _localStorageCache: {} as Record<string, string> },
        addEventListener: () => {},
        app: {
          dpiScale: 1,
          file: { permission: opts.search.includes('permission=readonly') ? 'readonly' : 'edit' },
          isReadOnly: () => opts.search.includes('permission=readonly'),
          events: {
            on: (name: string, fn: (ev: unknown) => void) => {
              const list = eventHandlers.get(name) ?? [];
              list.push(fn);
              eventHandlers.set(name, list);
            },
          },
          activeDocument: {
            getScaleZoom: (ratio: number) => currentZoom + Math.log(ratio) / Math.log(1.2),
            activeLayout: {
              type: 'ViewLayoutWriter',
              theUserChoseTheView: Boolean(opts.userChoseView),
              getDocumentAnchorSection: () => ({ size: [opts.availW ?? 390, 800] }),
              getPagesWidth: () => opts.pagesW ?? 470,
              applyZoom: (z: number) => {
                appliedZooms.push(z);
                currentZoom = z;
              },
            },
          },
          map: {
            _docLoaded: true,
            _permission: opts.search.includes('permission=readonly') ? 'readonly' : 'edit',
            isReadOnlyMode() { return this._permission === 'readonly'; },
            getMinZoom: () => 1,
            getMaxZoom: () => 18,
            getDocType: () => opts.docType,
            on: (name: string, fn: (ev: unknown) => void) => {
              const list = mapHandlers.get(name) ?? [];
              list.push(fn);
              mapHandlers.set(name, list);
            },
            setZoom: (z: number) => {
              setZoomCalls.push(z);
              currentZoom = z;
            },
            _docLayer: {
              _docType: opts.docType,
            },
            wopi: { UserCanWrite: !opts.search.includes('permission=readonly'), _appLoaded: true },
          },
        },
      };

      const ctx = {
        window: win,
        URLSearchParams,
        URL,
        Event,
        setTimeout: (fn: () => void) => {
          scheduledTimers.push(fn);
          return scheduledTimers.length;
        },
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        document: {
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener: (name: string, fn: (ev: unknown) => void) => {
            const list = docListeners.get(name) ?? [];
            list.push(fn);
            docListeners.set(name, list);
          },
          documentElement: {
            classList: {
              add: (c: string) => classes.add(c),
              remove: (c: string) => classes.delete(c),
              contains: (c: string) => classes.has(c),
            },
          },
        },
      };

      vm.runInNewContext(brandingJs, ctx);
      if (opts.triggerTwoFingerPinchBeforeTimeout) {
        for (const fn of docListeners.get('touchstart') ?? []) {
          fn({ touches: [{}, {}] });
        }
      }
      for (const fn of scheduledTimers) {
        fn();
      }
      return {
        classes,
        appliedZooms,
        setZoomCalls,
        emitPermission: (perm: string) => {
          for (const fn of eventHandlers.get('updatepermission') ?? []) {
            fn({ detail: { perm } });
          }
        },
      };
    };

    // 3a. Mobile Writer readonly: sets imcodes-collabora-readonly AND fits page width smoothly (un-floored)
    const writerMobile = runFullScript({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      docType: 'text',
      initialZoom: 6,
      availW: 390,
      pagesW: 470,
    });
    expect(writerMobile.classes.has('imcodes-collabora-mobile')).toBe(true);
    expect(writerMobile.classes.has('imcodes-collabora-readonly')).toBe(true);
    expect(writerMobile.appliedZooms).toHaveLength(1);
    expect(writerMobile.appliedZooms[0]).toBeLessThan(6);
    expect(writerMobile.appliedZooms[0]).toBeGreaterThan(4.5);

    // 3b. Mobile Edit mode: no imcodes-collabora-readonly initially; updatepermission toggles it cleanly
    const writerEdit = runFullScript({
      search: '?WOPISrc=test&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      docType: 'text',
    });
    expect(writerEdit.classes.has('imcodes-collabora-readonly')).toBe(false);
    writerEdit.emitPermission('readonly');
    expect(writerEdit.classes.has('imcodes-collabora-readonly')).toBe(true);
    writerEdit.emitPermission('edit');
    expect(writerEdit.classes.has('imcodes-collabora-readonly')).toBe(false);

    // 3c. Skips Calc, Impress, Desktop, and user pinch-zoom
    const calcMobile = runFullScript({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      docType: 'spreadsheet',
    });
    expect(calcMobile.appliedZooms).toEqual([]);

    const impressMobile = runFullScript({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      docType: 'presentation',
    });
    expect(impressMobile.appliedZooms).toEqual([]);

    const writerDesktop = runFullScript({
      search: '?WOPISrc=test',
      innerWidth: 1440,
      browserMobile: false,
      docType: 'text',
    });
    expect(writerDesktop.classes.size).toBe(0);
    expect(writerDesktop.appliedZooms).toEqual([]);

    const writerPinched = runFullScript({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      docType: 'text',
      triggerTwoFingerPinchBeforeTimeout: true,
    });
    expect(writerPinched.appliedZooms).toEqual([]);
  });

  it('measures real ViewLayoutWriter pageRectangleList width, caps vertical getCenteringOffset near top, and resists Collabora post-load _fitWidthZoom integer shrink', () => {
    const brandingJs = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.js'), 'utf8');

    const runRealisticWriter = (opts: {
      search: string;
      innerWidth: number;
      browserMobile: boolean;
      dpr?: number;
      pageRectangleList?: number[][];
      twipsToPixelsBase?: number;
      fileSizePx?: number;
      docSizeX?: number;
      withGetPagesWidth?: number;
      withSectionRefresh?: boolean;
      withRebuildView?: boolean;
    }) => {
      const eventHandlers = new Map<string, Array<(ev: unknown) => void>>();
      const mapHandlers = new Map<string, Array<(ev: unknown) => void>>();
      const docListeners = new Map<string, Array<(ev: unknown) => void>>();
      const scheduledTimers = new Map<number, () => void>();
      let nextTimerId = 1;
      const dpr = opts.dpr ?? 3;
      let anchorW = opts.innerWidth * dpr;
      let currentZoom = 6;
      const applyZoomCalls: number[] = [];
      let origFitWidthCalled = 0;
      let refreshCalls = 0;
      let rebuildCalls = 0;
      let requestReDrawCalls = 0;

      const emitMap = (name: string) => {
        for (const fn of mapHandlers.get(name) ?? []) {
          fn({});
        }
      };

      const activeLayout: Record<string, unknown> = {
        type: 'ViewLayoutWriter',
        theUserChoseTheView: false,
        getDocumentAnchorSection: () => ({ size: [anchorW, 800 * dpr] }),
        getCenteringOffset: () => [50, 180 * dpr],
        applyZoom: (z: number) => {
          applyZoomCalls.push(z);
          currentZoom = z;
          emitMap('zoomstart');
        },
      };
      if (typeof opts.withGetPagesWidth === 'number') {
        activeLayout.getPagesWidth = () => opts.withGetPagesWidth;
      }
      if (opts.withSectionRefresh !== false) {
        activeLayout.refreshVisibleAreaRectangle = () => { refreshCalls += 1; };
      }
      if (opts.withRebuildView) {
        activeLayout.rebuildSingleWindowView = () => { rebuildCalls += 1; };
      }

      const appObj: Record<string, unknown> = {
        dpiScale: dpr,
        get twipsToPixels() {
          const base = opts.twipsToPixelsBase ?? 0.08;
          return base * Math.pow(1.2, currentZoom - 6);
        },
        file: {
          permission: opts.search.includes('permission=readonly') ? 'readonly' : 'edit',
          writer: opts.pageRectangleList !== undefined ? { pageRectangleList: opts.pageRectangleList } : undefined,
        },
        isReadOnly: () => opts.search.includes('permission=readonly'),
        events: {
          on: (name: string, fn: (ev: unknown) => void) => {
            const list = eventHandlers.get(name) ?? [];
            list.push(fn);
            eventHandlers.set(name, list);
          },
        },
        activeDocument: {
          ...(typeof opts.fileSizePx === 'number' ? { fileSize: { pX: opts.fileSizePx } } : {}),
          getScaleZoom: (ratio: number) => currentZoom + Math.log(ratio) / Math.log(1.2),
          activeLayout,
        },
        ...(opts.withSectionRefresh !== false ? { sectionContainer: { requestReDraw: () => { requestReDrawCalls += 1; } } } : {}),
        map: {
          _docLoaded: true,
          _permission: opts.search.includes('permission=readonly') ? 'readonly' : 'edit',
          isReadOnlyMode() { return this._permission === 'readonly'; },
          getMinZoom: () => 1,
          getMaxZoom: () => 18,
          getDocType: () => 'text',
          getZoom: () => currentZoom,
          getDocSize: () => ({ x: opts.docSizeX ?? 500 }),
          setZoom: (z: number) => {
            currentZoom = z;
            emitMap('zoomstart');
          },
          on: (name: string, fn: (ev: unknown) => void) => {
            const list = mapHandlers.get(name) ?? [];
            list.push(fn);
            mapHandlers.set(name, list);
          },
          _docLayer: {
            _docType: 'text',
            _fitWidthZoom: () => {
              origFitWidthCalled += 1;
              currentZoom = Math.floor(currentZoom - 0.5);
              emitMap('zoomstart');
            },
          },
          wopi: { UserCanWrite: !opts.search.includes('permission=readonly'), _appLoaded: true },
        },
      };

      const win: Record<string, unknown> = {
        location: { search: opts.search, origin: 'https://im.example.com' },
        innerWidth: opts.innerWidth,
        screen: { width: opts.innerWidth },
        L: { Browser: { mobile: opts.browserMobile } },
        mode: {
          isSmallScreenDevice: () => opts.browserMobile && opts.innerWidth <= 768,
          isTablet: () => false,
          getDeviceFormFactor: () => (opts.browserMobile && opts.innerWidth <= 768 ? 'mobile' : 'desktop'),
        },
        prefs: { _localStorageCache: {} as Record<string, string> },
        addEventListener: () => {},
        app: appObj,
      };

      const ctx = {
        window: win,
        URLSearchParams,
        URL,
        Event,
        setTimeout: (fn: () => void) => {
          const id = nextTimerId++;
          scheduledTimers.set(id, fn);
          return id;
        },
        clearTimeout: (id: number) => {
          scheduledTimers.delete(id);
        },
        setInterval: () => 1,
        clearInterval: () => {},
        document: {
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener: (name: string, fn: (ev: unknown) => void) => {
            const list = docListeners.get(name) ?? [];
            list.push(fn);
            docListeners.set(name, list);
          },
          documentElement: { classList: { add: () => {}, remove: () => {}, contains: () => false } },
        },
      };

      vm.runInNewContext(brandingJs, ctx);
      const flushTimers = () => {
        for (const fn of [...scheduledTimers.values()]) {
          scheduledTimers.clear();
          fn();
        }
      };
      flushTimers();

      return {
        appObj,
        activeLayout,
        getCenteringOffset: () => (activeLayout.getCenteringOffset as () => number[])(),
        getCurrentZoom: () => currentZoom,
        applyZoomCalls,
        getOrigFitWidthCalled: () => origFitWidthCalled,
        getRefreshCalls: () => refreshCalls,
        getRebuildCalls: () => rebuildCalls,
        getRequestReDrawCalls: () => requestReDrawCalls,
        setAnchorCssWidth: (w: number) => { anchorW = w * dpr; },
        emitDocLoaded: () => { emitMap('docloaded'); flushTimers(); },
        emitResize: () => { emitMap('resize'); flushTimers(); },
        emitPermission: (perm: string) => {
          for (const fn of eventHandlers.get('updatepermission') ?? []) fn({ detail: { perm } });
          flushTimers();
        },
        runNativeFitWidthZoom: () => {
          ((appObj.map as Record<string, unknown>)._docLayer as { _fitWidthZoom: () => void })._fitWidthZoom();
          flushTimers();
        },
        triggerPinch: () => {
          for (const fn of docListeners.get('touchstart') ?? []) fn({ touches: [{}, {}] });
        },
      };
    };

    // 1. Mobile Preview without getPagesWidth(): uses pageRectangleList * twipsToPixels, NOT docSize.x (which has margins),
    //    caps vertical getCenteringOffset to <= Math.round(8 * dpr), and keeps xOffset intact.
    const preview = runRealisticWriter({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      dpr: 3,
      pageRectangleList: [[284, 284, 11906, 16838]],
      twipsToPixelsBase: 0.08, // 11906 * 0.08 = 952.48 core px vs avail = 390*3 - 24 = 1146 -> zoom > 6 (narrow docSize would shrink!)
      docSizeX: 500, // misleading outer docSize (382 / 500 would zoom OUT instead of IN!)
      withSectionRefresh: true,
      withRebuildView: true,
    });
    const zoomAfterInit = preview.getCurrentZoom();
    expect(zoomAfterInit).toBeGreaterThan(6.9); // fills ~97.9% of 390px viewport cleanly
    expect(preview.getCenteringOffset()).toEqual([50, 24]); // 8 * dpr=3; horizontal 50 preserved
    expect(preview.getRefreshCalls()).toBeGreaterThan(0);
    expect(preview.getRebuildCalls()).toBeGreaterThan(0);
    expect(preview.getRequestReDrawCalls()).toBeGreaterThan(0);

    // 2. Repeated docloaded/updatepermission does not double-wrap getCenteringOffset and resists _fitWidthZoom floor shrink
    const wrappedFnRef = preview.activeLayout.getCenteringOffset;
    preview.emitDocLoaded();
    preview.emitPermission('readonly');
    expect(preview.activeLayout.getCenteringOffset).toBe(wrappedFnRef);
    preview.runNativeFitWidthZoom();
    expect(preview.getOrigFitWidthCalled()).toBe(0);
    expect(preview.getCurrentZoom()).toBe(zoomAfterInit);

    // 3. Resize changes available width (>2%): re-applies exact fractional zoom cleanly; then user pinch stops further auto-fits
    preview.setAnchorCssWidth(430);
    preview.emitResize();
    const zoomAfterResize = preview.getCurrentZoom();
    expect(zoomAfterResize).toBeGreaterThan(zoomAfterInit);

    preview.triggerPinch();
    preview.setAnchorCssWidth(320);
    preview.emitResize();
    preview.runNativeFitWidthZoom();
    expect(preview.getOrigFitWidthCalled()).toBe(0);
    expect(preview.getCurrentZoom()).toBe(zoomAfterResize);

    // 4. Mobile Edit mode also gets real pageRectangleList measurement & top anchor
    const edit = runRealisticWriter({
      search: '?WOPISrc=test&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      dpr: 2,
      pageRectangleList: [[284, 284, 11906, 16838]],
      twipsToPixelsBase: 0.08,
      withSectionRefresh: false, // boundary check: missing sectionContainer & refreshVisibleAreaRectangle never throws
    });
    expect(edit.getCurrentZoom()).toBeLessThan(6);
    expect(edit.getCurrentZoom()).toBeGreaterThan(4.5);
    expect(edit.getCenteringOffset()).toEqual([50, 16]); // Math.round(8 * dpr=2)

    // 5. Fallback chain when pageRectangleList is empty or twipsToPixels <= 0 -> fileSize.pX fallback (without getPagesWidth)
    const fallbackPx = runRealisticWriter({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      dpr: 2,
      pageRectangleList: [],
      twipsToPixelsBase: 0,
      fileSizePx: 1000, // availCoreW = 390*2 - 16 = 764 -> ratio = 0.764 -> fractional zoom < 6
    });
    expect(fallbackPx.getCurrentZoom()).toBeLessThan(6);
    expect(fallbackPx.getCurrentZoom()).toBeGreaterThan(4);

    // 5b. Counterexample: fallback docSize applies first, then late-arriving pageRectangleList updates zoom
    //     even when container width (availW) stays identical
    let lateT2p = 0;
    const lateFileWriter: { pageRectangleList: number[][] } = { pageRectangleList: [] };
    const lateDoc = runRealisticWriter({
      search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1',
      innerWidth: 390,
      browserMobile: true,
      dpr: 3,
      pageRectangleList: [],
      twipsToPixelsBase: 0,
      docSizeX: 500, // 382 / 500 = 0.764 -> fallback shrinks zoom < 6
    });
    const zoomAfterFallback = lateDoc.getCurrentZoom();
    expect(zoomAfterFallback).toBeLessThan(6);
    lateFileWriter.pageRectangleList = [[284, 284, 11906, 16838]];
    lateT2p = 0.08;
    Object.defineProperty(lateDoc.appObj, 'twipsToPixels', {
      configurable: true,
      get: () => lateT2p * Math.pow(1.2, lateDoc.getCurrentZoom() - 6),
    });
    (lateDoc.appObj.file as { writer?: unknown }).writer = lateFileWriter;
    // Constant container width (390) + constant currentZoom: resize/layout settle must still switch to pageRectangleList!
    lateDoc.emitResize();
    expect(lateDoc.getCurrentZoom()).toBeGreaterThan(6.9);

    // 6. Desktop viewport leaves getCenteringOffset & zoom completely untouched
    const desktop = runRealisticWriter({
      search: '?WOPISrc=test&permission=readonly',
      innerWidth: 1440,
      browserMobile: false,
      dpr: 2,
      pageRectangleList: [[284, 284, 11906, 16838]],
    });
    expect(desktop.applyZoomCalls).toEqual([]);
    expect(desktop.getCenteringOffset()).toEqual([50, 360]);
  });

  it('opens narrow portrait A4 Writer previews at readable content-width zoom (~68-76%) with symmetric horizontal centering and safe boundaries', () => {
    const brandingPath = resolve(__dirname, '../../../deploy/collabora/branding-custom.js');
    const brandingSource = readFileSync(brandingPath, 'utf8');

    const runContentZoomWriter = (opts: {
      innerWidth: number;
      innerHeight?: number;
      dpr?: number;
      initialZoom?: number;
      pageWidthTwips?: number;
      pageHeightTwips?: number;
      layoutType?: string;
      docType?: string;
      containerClientWidth?: number;
      delayedScrollWidth?: number;
      deferInitialTimers?: boolean;
      throwOnScrollLeft?: boolean;
      omitContainer?: boolean;
      omitZoomToFactor?: boolean;
      uiZoomLabel?: string;
    }) => {
      const dpr = opts.dpr ?? 3;
      let innerWidth = opts.innerWidth;
      let innerHeight = opts.innerHeight ?? 844;
      let currentZoom = opts.initialZoom ?? 10;
      const pageW = opts.pageWidthTwips ?? 11906;
      const pageH = opts.pageHeightTwips ?? 16838;
      const anchorPadding = 12;
      const zoomToFactor = (z: number) => Math.pow(1.2, z - 10);
      const t2p = () => (dpr / 15) * zoomToFactor(currentZoom);
      const getAnchorWidth = () => Math.max(200, Math.round(innerWidth * dpr) - anchorPadding * 2);
      const applyZoomCalls: number[] = [];
      const docEvents: Record<string, Array<(e?: unknown) => void>> = {};
      const mapEvents: Record<string, Array<(e?: unknown) => void>> = {};
      const scheduledTimers = new Map<number, () => void>();
      let nextTimerId = 1;
      let scrollLeftValue = 0;

      const docContainer = {
        scrollTop: 0,
        scrollHeight: 2400,
        clientHeight: innerHeight,
        clientWidth: opts.containerClientWidth ?? innerWidth,
        get scrollWidth() {
          const factor = zoomToFactor(currentZoom);
          const renderedCssW = Math.round((pageW / 15) * factor);
          return opts.delayedScrollWidth !== undefined ? currentScrollWidth : Math.max(this.clientWidth, renderedCssW);
        },
        get scrollLeft() {
          return scrollLeftValue;
        },
        set scrollLeft(v: number) {
          if (opts.throwOnScrollLeft) throw new Error('readonly scrollLeft');
          scrollLeftValue = v;
        },
      };
      let currentScrollWidth = opts.delayedScrollWidth !== undefined ? (opts.containerClientWidth ?? innerWidth) : 0;

      const sandbox: Record<string, unknown> = {
        URL,
        URLSearchParams,
        Event,
        setTimeout: (fn: () => void) => {
          const id = nextTimerId++;
          scheduledTimers.set(id, fn);
          return id;
        },
        clearTimeout: (id: number) => {
          scheduledTimers.delete(id);
        },
        setInterval: () => 1,
        clearInterval: () => {},
        requestAnimationFrame: (cb: () => void) => cb(),
        window: null as unknown,
        document: {
          referrer: 'https://im.example.com/',
          getElementById: (id: string) => (!opts.omitContainer && id === 'document-container' ? docContainer : null),
          querySelector: (sel: string) => (
            opts.uiZoomLabel && sel.includes('#zoom-input')
              ? { value: opts.uiZoomLabel, textContent: opts.uiZoomLabel }
              : null
          ),
          querySelectorAll: () => [],
          addEventListener: () => {},
          documentElement: { classList: { add: () => {}, remove: () => {} } },
        },
      };

      const win: Record<string, unknown> = {
        location: { search: '?WOPISrc=test&permission=readonly&imcodes_mobile=1', origin: 'https://im.example.com' },
        innerWidth,
        innerHeight,
        screen: { width: innerWidth },
        L: { Browser: { mobile: true } },
        mode: {
          isSmallScreenDevice: () => true,
          isTablet: () => innerWidth >= 700,
          getDeviceFormFactor: () => (innerWidth >= 700 ? 'tablet' : 'mobile'),
        },
        prefs: { _localStorageCache: {} },
        addEventListener: () => {},
        requestAnimationFrame: (cb: () => void) => cb(),
        app: {
          dpiScale: dpr,
          file: { permission: 'readonly' },
          isReadOnly: () => true,
          events: {
            on: (name: string, fn: (e?: unknown) => void) => {
              docEvents[name] ??= [];
              docEvents[name].push(fn);
            },
          },
          activeDocument: {
            getScaleZoom: (ratio: number) => currentZoom + Math.log(ratio) / Math.log(1.2),
            activeLayout: {
              type: opts.layoutType ?? 'ViewLayoutWriter',
              theUserChoseTheView: false,
              getDocumentAnchorSection: () => ({ size: [getAnchorWidth(), Math.round(innerHeight * dpr)] }),
              getPagesWidth: () => Math.round(pageW * t2p()),
              get viewRectangles() {
                return [[0, 0, pageW, pageH]];
              },
              getCenteringOffset: () => [0, Math.round(6 * dpr)],
              applyZoom: (z: number) => {
                applyZoomCalls.push(z);
                currentZoom = z;
              },
            },
          },
          map: {
            _docLoaded: true,
            _permission: 'readonly',
            isReadOnlyMode: () => true,
            getMinZoom: () => 2,
            getMaxZoom: () => 18,
            getDocType: () => opts.docType ?? 'text',
            getZoom: () => currentZoom,
            ...(opts.omitZoomToFactor ? {} : { zoomToFactor }),
            setZoom: (z: number) => {
              currentZoom = z;
            },
            on: (name: string, fn: (e?: unknown) => void) => {
              mapEvents[name] ??= [];
              mapEvents[name].push(fn);
            },
            _docLayer: {
              _docType: opts.docType ?? 'text',
              _currentPage: 0,
              _pages: 3,
              _fitWidthZoom: () => {},
            },
            wopi: { UserCanWrite: false, _appLoaded: true },
          },
        },
      };
      sandbox.window = win;
      vm.runInNewContext(brandingSource, sandbox);

      const flushTimers = () => {
        while (scheduledTimers.size > 0) {
          const first = scheduledTimers.entries().next();
          if (first.done) break;
          const [id, fn] = first.value;
          scheduledTimers.delete(id);
          fn();
        }
      };

      const emitDocLoaded = () => {
        for (const fn of mapEvents.docloaded ?? []) fn();
        for (const fn of docEvents.docloaded ?? []) fn();
      };

      if (!opts.deferInitialTimers) {
        // Trigger docloaded + timers
        emitDocLoaded();
        flushTimers();
      }

      return {
        getZoom: () => currentZoom,
        getFactor: () => zoomToFactor(currentZoom),
        getScrollLeft: () => scrollLeftValue,
        getExpectedCenter: () => Math.round((docContainer.scrollWidth - docContainer.clientWidth) / 2),
        setViewport: (w: number, h: number) => {
          innerWidth = w;
          innerHeight = h;
          win.innerWidth = w;
          win.innerHeight = h;
          docContainer.clientWidth = w;
          docContainer.clientHeight = h;
          for (const fn of mapEvents.resize ?? []) fn();
          flushTimers();
        },
        setDelayedScrollWidth: (sw: number) => {
          currentScrollWidth = sw;
        },
        setUserScrollLeft: (sl: number) => {
          scrollLeftValue = sl;
        },
        flushFitWidthOnly: () => {
          if (scheduledTimers.size === 0) emitDocLoaded();
          while (scheduledTimers.size > 0 && applyZoomCalls.length === 0) {
            const first = scheduledTimers.entries().next();
            if (first.done) break;
            const [id, fn] = first.value;
            scheduledTimers.delete(id);
            fn();
          }
        },
        flushTimers,
        applyZoomCalls,
      };
    };

    // 1. Standard A4 (11906 twips) on 360/390/430px portrait starting at zoom=10 lands in 68-76% instead of ~48%
    const p360 = runContentZoomWriter({ innerWidth: 360, dpr: 3, initialZoom: 10 });
    expect(p360.getFactor()).toBeGreaterThanOrEqual(0.675);
    expect(p360.getFactor()).toBeLessThanOrEqual(0.765);
    expect(p360.getScrollLeft()).toBe(p360.getExpectedCenter());
    expect(p360.getScrollLeft()).toBeGreaterThan(0);

    const p390 = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10 });
    expect(p390.getFactor()).toBeGreaterThanOrEqual(0.69);
    expect(p390.getFactor()).toBeLessThanOrEqual(0.73);
    expect(p390.getScrollLeft()).toBe(p390.getExpectedCenter());

    const p430 = runContentZoomWriter({ innerWidth: 430, dpr: 3, initialZoom: 10 });
    expect(p430.getFactor()).toBeGreaterThanOrEqual(0.75);
    expect(p430.getFactor()).toBeLessThanOrEqual(0.77);
    expect(p430.getScrollLeft()).toBe(p430.getExpectedCenter());

    // 2. Starting after Collabora _fitWidthZoom (zoom=6, currentFactor ~ 0.482) produces the exact same boosted content zoom
    const fromFitWidth = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 6 });
    expect(fromFitWidth.getFactor()).toBeCloseTo(p390.getFactor(), 2);
    expect(fromFitWidth.getScrollLeft()).toBe(fromFitWidth.getExpectedCenter());

    // 3. Idempotent on repeat resize, and handles portrait -> landscape -> portrait cleanly without oscillation
    const callsBefore = fromFitWidth.applyZoomCalls.length;
    fromFitWidth.setViewport(390, 844);
    expect(fromFitWidth.applyZoomCalls.length).toBe(callsBefore);
    fromFitWidth.setViewport(844, 390);
    expect(fromFitWidth.getFactor()).toBeGreaterThan(0.95);
    fromFitWidth.setViewport(390, 844);
    expect(fromFitWidth.getFactor()).toBeCloseTo(p390.getFactor(), 2);
    expect(fromFitWidth.getScrollLeft()).toBe(fromFitWidth.getExpectedCenter());

    // 4. Tablet (768px), ViewLayoutMultiPage, and Calc remain unaffected
    const tablet = runContentZoomWriter({ innerWidth: 768, dpr: 2, initialZoom: 10 });
    expect(tablet.getScrollLeft()).toBe(0);

    const multiPage = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, layoutType: 'ViewLayoutMultiPage' });
    expect(multiPage.applyZoomCalls).toEqual([]);
    expect(multiPage.getScrollLeft()).toBe(0);

    const calc = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, docType: 'spreadsheet' });
    expect(calc.applyZoomCalls).toEqual([]);

    // 5. Boundary safety: extreme page widths clamp cleanly; missing/0-width/throwing scrollLeft fail soft
    const hugePage = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, pageWidthTwips: 50000 });
    expect(hugePage.getZoom()).toBeGreaterThanOrEqual(2);
    expect(hugePage.getZoom()).toBeLessThanOrEqual(18);

    const tinyPage = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, pageWidthTwips: 2500 });
    expect(tinyPage.getZoom()).toBeGreaterThanOrEqual(2);
    expect(tinyPage.getZoom()).toBeLessThanOrEqual(18);

    expect(() => runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, omitContainer: true })).not.toThrow();
    expect(() => runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, containerClientWidth: 0 })).not.toThrow();
    expect(() => runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, throwOnScrollLeft: true })).not.toThrow();

    // 6. Delayed horizontal layout centers on 60ms retry when at scrollLeft=0, and skips if user already scrolled
    const delayedAuto = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, delayedScrollWidth: 560, deferInitialTimers: true });
    delayedAuto.flushFitWidthOnly();
    expect(delayedAuto.getScrollLeft()).toBe(0);
    delayedAuto.setDelayedScrollWidth(560);
    delayedAuto.flushTimers();
    expect(delayedAuto.getScrollLeft()).toBe(85);

    const delayedUser = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, delayedScrollWidth: 560, deferInitialTimers: true });
    delayedUser.flushFitWidthOnly();
    expect(delayedUser.getScrollLeft()).toBe(0);
    delayedUser.setDelayedScrollWidth(560);
    delayedUser.setUserScrollLeft(75);
    delayedUser.flushTimers();
    expect(delayedUser.getScrollLeft()).toBe(75);

    // 7. Fallback path when map.zoomToFactor is unavailable:
    //    (a) Starting from zoom=10 (100%), zoom converges to ~70.8% and repeat resize / rotation does NOT re-shrink to ~51%
    const noZtf10 = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 10, omitZoomToFactor: true });
    expect(noZtf10.getFactor()).toBeCloseTo(p390.getFactor(), 2);
    expect(noZtf10.getScrollLeft()).toBe(noZtf10.getExpectedCenter());
    noZtf10.setViewport(390, 844);
    expect(noZtf10.getFactor()).toBeCloseTo(p390.getFactor(), 2);
    noZtf10.setViewport(844, 390);
    expect(noZtf10.getFactor()).toBeGreaterThan(0.95);
    noZtf10.setViewport(390, 844);
    expect(noZtf10.getFactor()).toBeCloseTo(p390.getFactor(), 2);

    //    (b) Starting from zoom=6 (~48% after Collabora _fitWidthZoom) WITHOUT zoomToFactor recovers to readable ~70.8% and stays stable on repeat resize
    const noZtf6 = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 6, omitZoomToFactor: true });
    expect(noZtf6.getFactor()).toBeCloseTo(p390.getFactor(), 2);
    expect(noZtf6.getScrollLeft()).toBe(noZtf6.getExpectedCenter());
    noZtf6.setViewport(390, 844);
    expect(noZtf6.getFactor()).toBeCloseTo(p390.getFactor(), 2);

    //    (c) Starting at ~72% (UI caption "72%") WITHOUT zoomToFactor stays at ~71% instead of double-shrinking to ~51%
    const noZtf72 = runContentZoomWriter({ innerWidth: 390, dpr: 3, initialZoom: 8.2, omitZoomToFactor: true, uiZoomLabel: '72%' });
    expect(noZtf72.getFactor()).toBeCloseTo(p390.getFactor(), 2);
  });

  it('appends valid native clientOrigin to config requests, accepts native postMessage origins in branding-custom.js, and removes 420px/480px minHeight in compact landscape', async () => {
    // 1. fetchCloudDocOnlyOfficeConfig & fetchOnlyOfficeConfig pass native clientOrigin when available
    const api = await import('../../src/api.js');
    const seenUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({ enabled: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const origLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...origLocation, origin: 'capacitor://localhost', pathname: '/' },
    });
    try {
      await api.fetchCloudDocOnlyOfficeConfig('cdoc_native', { mode: 'edit', mobile: true });
      await api.fetchOnlyOfficeConfig('srv-1', { path: '/work/doc.docx', mode: 'edit', mobile: true });
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
    }

    expect(seenUrls[0]).toContain('/api/cloud-docs/cdoc_native/onlyoffice/config');
    expect(new URL(seenUrls[0]!, 'https://im.example.com').searchParams.get('clientOrigin')).toBe('capacitor://localhost');
    expect(seenUrls[1]).toContain('/api/server/srv-1/onlyoffice/config');
    expect(new URL(seenUrls[1]!, 'https://im.example.com').searchParams.get('clientOrigin')).toBe('capacitor://localhost');

    // 2. deploy/collabora/branding-custom.js resolves capacitor://localhost & app.map.wopi.PostMessageOrigin without document.referrer
    const brandingJs = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.js'), 'utf8');
    const winListeners = new Map<string, Array<(ev: unknown) => void>>();
    const postedReplies: Array<{ data: unknown; targetOrigin: string }> = [];
    const parentWin = {
      postMessage: (data: unknown, targetOrigin: string) => {
        postedReplies.push({ data, targetOrigin });
      },
    };
    const customWin: Record<string, unknown> = {
      parent: parentWin,
      location: { search: '?WOPISrc=test&imcodes_mobile=1', origin: 'https://im.example.com', href: 'https://im.example.com/collabora/browser/abc/cool.html' },
      innerWidth: 390,
      screen: { width: 390 },
      postMessageOrigin: 'capacitor://localhost',
      L: { Browser: { mobile: true } },
      mode: { isSmallScreenDevice: () => true, isTablet: () => false, getDeviceFormFactor: () => 'mobile' },
      prefs: { _localStorageCache: {} as Record<string, string> },
      addEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(name) ?? [];
        list.push(fn);
        winListeners.set(name, list);
      },
      app: {
        file: { permission: 'edit' },
        isReadOnly: () => false,
        events: { on: () => {} },
        map: {
          _docLoaded: true,
          getMinZoom: () => 1,
          getMaxZoom: () => 18,
          getZoom: () => 6,
          getCenter: () => ({ lat: 0, lng: 0 }),
          setZoom: () => {},
          setView: () => {},
          getDocType: () => 'spreadsheet',
          on: () => {},
          _docLayer: { _docType: 'spreadsheet' },
          wopi: { PostMessageOrigin: 'https://localhost', _appLoaded: true },
        },
      },
    };
    const ctx = {
      window: customWin,
      URLSearchParams,
      URL,
      Event,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      document: {
        referrer: '',
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        documentElement: { classList: { add: () => {}, remove: () => {}, contains: () => false } },
      },
    };
    vm.runInNewContext(brandingJs, ctx);
    const msgListeners = winListeners.get('message') ?? [];
    expect(msgListeners.length).toBeGreaterThan(0);

    for (const fn of msgListeners) {
      fn({ origin: 'capacitor://localhost', source: parentWin, data: { type: 'imcodes_capture_viewport', requestId: 'r1' } });
      fn({ origin: 'https://localhost', source: parentWin, data: { type: 'imcodes_capture_viewport', requestId: 'r2' } });
      fn({ origin: 'https://evil.com', source: parentWin, data: { type: 'imcodes_capture_viewport', requestId: 'r3' } });
    }
    expect(postedReplies.map((r) => r.targetOrigin)).toEqual(['capacitor://localhost', 'https://localhost']);

    // 3. Phone landscape (844x390) drops 480/420 minHeight on OfficePreview embedded container & wrap
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 844 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 390 });
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        engine: 'collabora',
        role: 'editor',
        allowDownload: true,
        canManageShare: true,
        isOwner: true,
        mode: 'edit',
        fileType: 'xlsx',
        documentType: 'cell',
        wopiSrc: 'https://im.example.com/api/wopi/files/cd_cdoc_land',
        wopiAccessToken: 'tok-land',
        wopiAccessTokenTtl: Date.now() + 3600_000,
        collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=test',
      }),
    })));
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container } = render(
      <OfficePreview
        cloudDocId="cdoc_land"
        path="budget.xlsx"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('[data-testid="onlyoffice-embedded-wrapper"]')).toBeTruthy();
    });
    const wrapperEl = container.querySelector('[data-testid="onlyoffice-embedded-wrapper"]') as HTMLElement;
    const wrapEl = container.querySelector('.office-preview-editor-wrap') as HTMLElement;
    expect(wrapperEl.style.minHeight).toBe('0px');
    expect(wrapEl.style.minHeight).toBe('0px');
  });

  it('collapses Collabora classic menubar on <768px phone edit mode, wires #toolbar-hamburger, and preserves >=768px tablet/desktop menubar', () => {
    const brandingCss = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.css'), 'utf8');
    const brandingJs = readFileSync(resolve(__dirname, '../../../deploy/collabora/branding-custom.js'), 'utf8');

    // 1. Phone menubar collapse and floating menu card stay strictly inside @media (max-width: 767px) (leaving >=768px iPad/desktop untouched)
    const media768Idx = brandingCss.indexOf('@media (max-width: 768px)');
    const media767Idx = brandingCss.indexOf('@media (max-width: 767px)');
    expect(media768Idx).toBeGreaterThan(-1);
    expect(media767Idx).toBeGreaterThan(media768Idx);

    const before767Css = brandingCss.slice(0, media767Idx);
    const phoneCss = brandingCss.slice(media767Idx);
    expect(before767Css).not.toContain('#main-menu-state:not(:checked) ~ #main-menu');
    expect(before767Css).not.toContain('#toolbar-hamburger');
    expect(phoneCss).toContain('#main-menu-state:not(:checked) ~ #main-menu');
    expect(phoneCss).toContain('#main-menu-state:checked ~ #main-menu');
    expect(phoneCss).toContain('nav.main-nav > :not(#main-menu-state):not(#main-menu)');
    expect(phoneCss).toContain('#toolbar-row');
    expect(phoneCss).toContain('#toolbar-up');
    expect(phoneCss).toContain('#toolbar-up .jsdialog.ui-spacer');
    expect(phoneCss).toContain('#toolbar-hamburger');
    expect(phoneCss).toContain('.main-menu-btn-icon');
    expect(phoneCss).toContain('html.imcodes-collabora-mobile.imcodes-collabora-readonly #main-menu');

    // 2. branding-custom.js reactively syncs proxy .imcodes-mobile-menu-btn across 767px/768px resizes without stealing nav.main-nav button
    const setupDom = (initialWidth: number) => {
      const docListeners = new Map<string, Array<(ev: unknown) => void>>();
      const winListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mqlListeners: Array<() => void> = [];
      let currentWidth = initialWidth;
      const hamburgerChildren: Array<{ className: string; remove: () => void }> = [];
      const menuState = { id: 'main-menu-state', checked: false, closest: () => null };
      const navBtn = {
        tagName: 'LABEL',
        id: 'main-menu-btn',
        className: 'main-menu-btn',
        attrs: { for: 'main-menu-state' },
        closest: () => null,
      };
      const hamburgerHost = {
        id: 'toolbar-hamburger',
        children: hamburgerChildren,
        querySelector: () => hamburgerChildren[0] ?? null,
        querySelectorAll: (sel: string) =>
          sel.includes('imcodes-mobile-menu-btn')
            ? hamburgerChildren.filter((c) => c.className.includes('imcodes-mobile-menu-btn'))
            : [],
        appendChild: (el: { className: string; remove: () => void }) => {
          el.remove = () => {
            const idx = hamburgerChildren.indexOf(el);
            if (idx >= 0) hamburgerChildren.splice(idx, 1);
          };
          hamburgerChildren.push(el);
          return el;
        },
      };
      const fakeDoc = {
        referrer: 'https://im.example.com/',
        getElementById: (id: string) => {
          if (id === 'main-menu-state') return menuState;
          if (id === 'toolbar-hamburger') return hamburgerHost;
          return null;
        },
        querySelector: (sel: string) => (sel.includes('main-menu-btn') ? navBtn : null),
        querySelectorAll: () => [],
        createElement: (tag: string) => ({
          tagName: tag.toUpperCase(),
          className: '',
          attrs: {} as Record<string, string>,
          children: [] as unknown[],
          remove: () => {},
          setAttribute(k: string, v: string) { this.attrs[k] = v; },
          appendChild(c: unknown) { this.children.push(c); return c; },
        }),
        addEventListener: (name: string, fn: (ev: unknown) => void) => {
          const list = docListeners.get(name) ?? [];
          list.push(fn);
          docListeners.set(name, list);
        },
        documentElement: {
          get clientWidth() { return currentWidth; },
          classList: { add: () => {}, remove: () => {}, contains: () => false },
        },
      };
      const fakeWin: Record<string, unknown> = {
        location: { search: '?WOPISrc=test&imcodes_mobile=1', origin: 'https://im.example.com', href: 'https://im.example.com/collabora/browser/abc/cool.html' },
        get innerWidth() { return currentWidth; },
        screen: { width: initialWidth },
        L: { Browser: { mobile: true } },
        mode: { isSmallScreenDevice: () => false, isTablet: () => true, getDeviceFormFactor: () => 'tablet' },
        prefs: { _localStorageCache: {} },
        matchMedia: (q: string) => ({
          get matches() { return q.includes('max-width: 767px') ? currentWidth <= 767 : false; },
          media: q,
          addEventListener: (_: string, fn: () => void) => { mqlListeners.push(fn); },
          removeEventListener: () => {},
        }),
        addEventListener: (name: string, fn: (ev: unknown) => void) => {
          const list = winListeners.get(name) ?? [];
          list.push(fn);
          winListeners.set(name, list);
        },
      };
      vm.runInNewContext(brandingJs, {
        window: fakeWin,
        document: fakeDoc,
        URLSearchParams,
        URL,
        Event,
        setTimeout: (fn: () => void) => { fn(); return 1; },
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
      });
      const resizeTo = (nextW: number) => {
        currentWidth = nextW;
        for (const fn of mqlListeners) fn();
        for (const fn of winListeners.get('resize') ?? []) fn({});
      };
      return { hamburgerChildren, menuState, docListeners, resizeTo };
    };

    // Same initialized session crossing 768 -> 390 -> 768 -> 390 updates proxy hamburger & preserves nav button
    const session = setupDom(768);
    expect(session.hamburgerChildren.length).toBe(0);

    // Wide -> narrow after load installs proxy toggle and closes on outside tap
    session.resizeTo(390);
    expect(session.hamburgerChildren.length).toBe(1);
    session.menuState.checked = true;
    for (const fn of session.docListeners.get('click') ?? []) {
      fn({ target: { id: 'document-canvas', closest: () => null } });
    }
    expect(session.menuState.checked).toBe(false);

    // Narrow -> wide removes proxy toggle, resets open state, and ignores outside clicks at >=768px
    session.menuState.checked = true;
    session.resizeTo(768);
    expect(session.hamburgerChildren.length).toBe(0);
    expect(session.menuState.checked).toBe(false);
    session.menuState.checked = true;
    for (const fn of session.docListeners.get('click') ?? []) {
      fn({ target: { id: 'document-canvas', closest: () => null } });
    }
    expect(session.menuState.checked).toBe(true);

    // Wide -> narrow again re-installs proxy toggle cleanly
    session.resizeTo(390);
    expect(session.hamburgerChildren.length).toBe(1);
  });
});
