/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStylesheetWithImports } from '../helpers/read-css.js';
const i18nMockState = vi.hoisted(() => ({
  overrides: null as Record<string, string> | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => i18nMockState.overrides?.[key] ?? (typeof fallback === 'string' ? fallback : key),
    i18n: { language: i18nMockState.overrides ? 'zh-CN' : 'en' },
  }),
}));

/** OfficePreview fetches its bytes from the chunked download URL. */
function installFetchStub(bytes = new Uint8Array([0, 0]).buffer): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes,
  })));
}

/** Simulates browser api.js execution + onload when loadOnlyOfficeScript appends a script tag in jsdom. */
function installOnlyOfficeScriptLoadMock(docEditor: unknown): ReturnType<typeof vi.spyOn> {
  const originalAppend = document.head.appendChild.bind(document.head);
  return vi.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
    const res = originalAppend(node);
    const el = node as HTMLScriptElement;
    if (el.tagName === 'SCRIPT' && el.dataset?.onlyofficeSrc) {
      setTimeout(() => {
        (window as unknown as { DocsAPI: { DocEditor: unknown } }).DocsAPI = { DocEditor: docEditor };
        el.onload?.(new Event('load'));
      }, 0);
    }
    return res;
  });
}

const pdfjsApi = vi.hoisted(() => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(),
}));

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?raw', () => ({
  default: '/* pdf worker source */',
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: pdfjsApi.GlobalWorkerOptions,
  getDocument: (...args: unknown[]) => pdfjsApi.getDocument(...args),
}));

// The real SheetJS escapes cell text, but the npm package is frozen at 0.18.5
// (fixes ship only on the SheetJS CDN), so the component must not depend on it.
// This mock returns markup verbatim to assert OUR sanitization does the work.
const xlsxApi = vi.hoisted(() => ({
  html: '',
  workbook: null as null | { SheetNames: string[]; Sheets: Record<string, unknown> },
}));

vi.mock('xlsx', () => ({
  read: () => xlsxApi.workbook ?? { SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!ref': 'A1:B2' } } },
  utils: { sheet_to_html: () => xlsxApi.html },
}));

function installCreateObjectURL(value: ((blob: Blob) => string) | undefined): void {
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value,
  });
}

function installResizeObserver(width: number): void {
  vi.stubGlobal('ResizeObserver', class {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      Object.defineProperty(target, 'clientWidth', { configurable: true, value: width });
      this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
    unobserve() {}
  });
}

function installControllableResizeObserver(initialWidth: number): { trigger: (width: number) => void } {
  let callback: ResizeObserverCallback | null = null;
  let target: Element | null = null;
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: ResizeObserverCallback) {
      callback = cb;
    }
    observe(nextTarget: Element) {
      target = nextTarget;
      Object.defineProperty(nextTarget, 'clientWidth', { configurable: true, value: initialWidth });
    }
    disconnect() {
      callback = null;
      target = null;
    }
    unobserve() {}
  });
  return {
    trigger(width: number) {
      if (!callback || !target) return;
      Object.defineProperty(target, 'clientWidth', { configurable: true, value: width });
      callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('OfficePreview PDF worker setup', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    pdfjsApi.GlobalWorkerOptions.workerSrc = '';
    pdfjsApi.getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 0,
        getPage: vi.fn(),
      }),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    installCreateObjectURL(originalCreateObjectURL);
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it('uses an inline blob URL for the pdf.js worker so preview does not depend on deployed asset chunks', async () => {
    installFetchStub();
    const createObjectURL = vi.fn(() => 'blob:imcodes-pdf-worker');
    installCreateObjectURL(createObjectURL);
    const { getPdfWorkerSrc } = await import('../../src/components/PdfLocalPreview.js');

    await expect(getPdfWorkerSrc()).resolves.toBe('blob:imcodes-pdf-worker');
    await expect(getPdfWorkerSrc()).resolves.toBe('blob:imcodes-pdf-worker');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
  });

  it('reports an explicit setup error when Blob URLs are unavailable', async () => {
    installFetchStub();
    installCreateObjectURL(undefined);
    const { getPdfWorkerSrc } = await import('../../src/components/PdfLocalPreview.js');

    await expect(getPdfWorkerSrc()).rejects.toThrow('PDF worker Blob URLs are unavailable');
  });

  it('configures PDF previews with the inline worker before opening the document', async () => {
    installFetchStub();
    installCreateObjectURL(vi.fn(() => 'blob:preview-worker'));
    installResizeObserver(320);
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    render(<OfficePreview srcUrl="https://example.test/doc" mimeType="application/pdf" path="/tmp/file.pdf" />);

    await waitFor(() => expect(pdfjsApi.getDocument).toHaveBeenCalled());
    expect(pdfjsApi.GlobalWorkerOptions.workerSrc).toBe('blob:preview-worker');
    expect(pdfjsApi.getDocument.mock.calls[0]?.[0]).toMatchObject({ data: expect.any(Uint8Array) });
  });

  it('cancels stale overlapping PDF renders so resized previews do not duplicate later pages', async () => {
    installFetchStub();
    installCreateObjectURL(vi.fn(() => 'blob:preview-worker'));
    const resize = installControllableResizeObserver(320);
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    const blockedPage = deferred<ReturnType<typeof makePdfPage>>();
    let getPageCallCount = 0;
    const makePdfPage = (pageNumber: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 140 * scale }),
      render: vi.fn(() => ({ promise: Promise.resolve() })),
      pageNumber,
    });
    const getPage = vi.fn((pageNumber: number) => {
      getPageCallCount += 1;
      if (getPageCallCount === 2) return blockedPage.promise;
      return Promise.resolve(makePdfPage(pageNumber));
    });
    pdfjsApi.getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 3,
        getPage,
      }),
    });
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const { container } = render(<OfficePreview srcUrl="https://example.test/doc" mimeType="application/pdf" path="/tmp/file.pdf" />);
    await waitFor(() => expect(getPage).toHaveBeenCalledTimes(2));
    expect(container.querySelectorAll('canvas')).toHaveLength(1);

    resize.trigger(360);
    await new Promise((resolve) => setTimeout(resolve, 180));
    await waitFor(() => {
      expect([...container.querySelectorAll('canvas')].map((canvas) => canvas.parentElement?.dataset.pdfPageNumber)).toEqual(['1', '2', '3']);
    });

    blockedPage.resolve(makePdfPage(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect([...container.querySelectorAll('canvas')].map((canvas) => canvas.parentElement?.dataset.pdfPageNumber)).toEqual(['1', '2', '3']);
    expect([...container.querySelectorAll('canvas')].map((canvas) => canvas.style.width)).toEqual(['360px', '360px', '360px']);
  });
});

describe('OfficePreview — XLSX sanitization', () => {
  const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  afterEach(() => {
    xlsxApi.workbook = null;
    cleanup();
  });

  it('strips scripts and event handlers from spreadsheet-derived markup', async () => {
    installFetchStub();
    xlsxApi.html = '<table><tr><td><script>window.__pwned = true;</script>'
      + '<img src=x onerror="window.__pwned = true">cell</td></tr></table>';
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container } = render(<OfficePreview srcUrl="https://example.test/doc" mimeType={XLSX_MIME} path="/tmp/a.xlsx" />);

    await waitFor(() => expect(container.querySelector('table')).not.toBeNull());
    // A spreadsheet is attacker-controlled input rendered through
    // dangerouslySetInnerHTML; neither vector may survive.
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('onerror') ?? null).toBeNull();
    expect(container.innerHTML).not.toContain('__pwned');
  });

  it('keeps ordinary table content intact', async () => {
    installFetchStub();
    xlsxApi.html = '<table><tr><td>hello</td><td>42</td></tr></table>';
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container } = render(<OfficePreview srcUrl="https://example.test/doc" mimeType={XLSX_MIME} path="/tmp/a.xlsx" />);

    await waitFor(() => expect(container.textContent).toContain('hello'));
    expect(container.textContent).toContain('42');
  });

  it.each([
    ['zero sheets', { SheetNames: [], Sheets: {} }],
    ['missing sheet object', { SheetNames: ['Sheet1'], Sheets: {} }],
    ['whitespace !ref', { SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!ref': '   ' } } }],
    ['malformed !ref', { SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!ref': ':B2' } } }],
  ] as const)('renders empty placeholder instead of throwing on %s', async (_label, wb) => {
    installFetchStub();
    xlsxApi.workbook = wb;
    xlsxApi.html = '<table><tr><td>should-not-render</td></tr></table>';
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container, getByTestId } = render(<OfficePreview srcUrl="https://example.test/empty" mimeType={XLSX_MIME} path="/tmp/empty.xlsx" />);

    await waitFor(() => expect(getByTestId('xlsx-preview-empty').textContent).toBe('This spreadsheet is empty'));
    expect(container.textContent).not.toContain('XLSX preview failed');
    expect(container.textContent).not.toContain('should-not-render');
  });
});

describe('OfficePreview — Embedded ONLYOFFICE & permission controls', () => {
  const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  afterEach(async () => {
    cleanup();
    const { resetOnlyOfficePrewarm } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('mounts DocsAPI.DocEditor when ONLYOFFICE is enabled, enforces allowDownload, and supports view/edit mode toggle', async () => {
    const docEditorSpy = vi.fn().mockImplementation(() => ({
      destroyEditor: vi.fn(),
    }));
    installOnlyOfficeScriptLoadMock(docEditorSpy);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.includes('/onlyoffice/config')) {
        const mode = urlStr.includes('mode=view') ? 'view' : 'edit';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            enabled: true,
            role: 'editor',
            allowDownload: false,
            canManageShare: true,
            isOwner: true,
            mode,
            publicUrl: 'https://im.example.com/onlyoffice',
            scriptUrl: 'https://im.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
            docToken: 'doc_tok_123',
            config: {
              documentType: 'cell',
              document: {
                fileType: 'xlsx',
                key: 'collab_key_123',
                title: 'budget.xlsx',
                url: 'https://im.example.com/api/onlyoffice/file/doc_tok_123?serverId=srv-1',
                permissions: {
                  edit: mode === 'edit',
                  download: false,
                },
              },
              editorConfig: {
                mode,
                callbackUrl: 'https://im.example.com/api/onlyoffice/callback/doc_tok_123?serverId=srv-1',
                user: { id: 'owner-1', name: 'Alice' },
              },
              token: 'jwt_123',
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([0, 0]).buffer,
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const onOpenShare = vi.fn();
    const { getByTestId, queryByTestId } = render(
      <OfficePreview
        srcUrl="https://example.test/budget.xlsx"
        mimeType={XLSX_MIME}
        path="/team/budget.xlsx"
        serverId="srv-1"
        onOpenShare={onOpenShare}
      />,
    );

    await waitFor(() => expect(getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy());
    await waitFor(() => expect(docEditorSpy).toHaveBeenCalledTimes(1));

    // Download link must be hidden when allowDownload is false
    expect(queryByTestId('onlyoffice-download-link')).toBeNull();

    // Share button is visible for owner/canManageShare
    const shareBtn = getByTestId('onlyoffice-open-share');
    shareBtn.click();
    expect(onOpenShare).toHaveBeenCalledTimes(1);

    // Switch from Co-Edit to Preview mode -> re-fetches config with mode=view
    const viewBtn = getByTestId('onlyoffice-mode-view');
    viewBtn.click();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).includes('/onlyoffice/config') && String(u).includes('mode=view')),
      ).toBe(true),
    );
  });

  it.each(['close', 'view', 'local', 'pagehide', 'beforeunload'] as const)(
    'releases exactly one Cloud Docs admission via keepalive on %s',
    async (exit) => {
      const docEditor = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));
      installOnlyOfficeScriptLoadMock(docEditor);
      const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/onlyoffice/config')) {
          const mode = url.includes('mode=view') ? 'view' : 'edit';
          return Response.json({
            enabled: true, role: 'editor', allowDownload: true, mode, engine: 'onlyoffice',
            editorSessionToken: mode === 'edit' ? 'test-editor-session' : undefined,
            fileUrl: 'https://files.test/notes.md',
            scriptUrl: 'https://files.test/api.js',
            config: {
              documentType: 'word',
              document: { fileType: 'md', key: 'notes-key', title: 'notes.md', url: 'https://files.test/notes.md' },
              editorConfig: { mode, user: { id: 'u', name: 'Editor' } },
            },
          });
        }
        if (url === 'https://files.test/notes.md') return new Response('# Markdown');
        return Response.json({ ok: true });
      });
      vi.stubGlobal('fetch', fetchMock);
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const mounted = render(<OfficePreview
        srcUrl="https://files.test/notes.md" mimeType="text/markdown" path="notes.md"
        cloudDocId="cdoc_editor_release" initialMode="edit"
      />);
      await waitFor(() => expect(docEditor).toHaveBeenCalledOnce());
      const releases = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/editor-session/release'));
      expect(releases()).toHaveLength(0);
      if (exit === 'view') fireEvent.click(mounted.getByTestId('onlyoffice-mode-view'));
      else if (exit === 'local') fireEvent.click(mounted.getByTestId('onlyoffice-fallback-btn'));
      else if (exit !== 'close') {
        fireEvent(window, new Event(exit));
        fireEvent(window, new Event('pagehide'));
      }
      if (exit !== 'close') await waitFor(() => expect(releases()).toHaveLength(1));
      mounted.unmount();
      await waitFor(() => expect(releases()).toHaveLength(1));
      const [url, init] = releases()[0]!;
      expect(String(url)).toContain('/api/cloud-docs/cdoc_editor_release/editor-session/release');
      expect(init).toMatchObject({
        method: 'POST', keepalive: true, body: JSON.stringify({ editorSessionToken: 'test-editor-session' }),
      });
    },
  );

  it('automatically falls back to local preview when ONLYOFFICE is disabled on the server', async () => {
    xlsxApi.html = '<table><tr><td>local-fallback-cell</td></tr></table>';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        if (urlStr.includes('/onlyoffice/config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              enabled: false,
              fallbackReason: 'onlyoffice_disabled',
              role: 'viewer',
              allowDownload: true,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0, 0]).buffer,
        };
      }),
    );

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container } = render(
      <OfficePreview
        srcUrl="https://example.test/budget.xlsx"
        mimeType={XLSX_MIME}
        path="/team/budget.xlsx"
        serverId="srv-1"
      />,
    );

    await waitFor(() => expect(container.textContent).toContain('local-fallback-cell'));
  });

  it('F7: automatically falls back to local preview via authorized fileUrl when ONLYOFFICE script load fails (even without srcUrl on external shares), cleans up failed script tag, and resets forceLocal on path change', async () => {
    xlsxApi.html = '<table><tr><td>external-fileurl-fallback-ok</td></tr></table>';
    const appendSpy = vi.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
      const el = node as HTMLScriptElement;
      if (el.tagName === 'SCRIPT') {
        setTimeout(() => {
          el.onerror?.(new Event('error'));
        }, 5);
      }
      return node;
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.includes('/onlyoffice/config')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            enabled: true,
            role: 'viewer',
            allowDownload: true,
            canManageShare: false,
            isOwner: false,
            mode: 'view',
            publicUrl: 'https://im.example.com/onlyoffice',
            scriptUrl: 'https://broken-onlyoffice.example.com/web-apps/apps/api/documents/api.js',
            docToken: 'doc_tok_ext_1',
            fileUrl: 'https://im.example.com/api/onlyoffice/file/doc_tok_ext_1?serverId=srv-1',
            config: {
              documentType: 'cell',
              document: {
                fileType: 'xlsx',
                key: 'collab_key_ext_1',
                title: 'external.xlsx',
                url: 'https://im.example.com/api/onlyoffice/file/doc_tok_ext_1?serverId=srv-1',
                permissions: { edit: false, download: true },
              },
              editorConfig: {
                mode: 'view',
                callbackUrl: 'https://im.example.com/api/onlyoffice/callback/doc_tok_ext_1?serverId=srv-1',
                user: { id: 'ext-1', name: 'Guest' },
              },
              token: 'jwt_ext_1',
            },
          }),
        };
      }
      if (urlStr.includes('/api/onlyoffice/file/doc_tok_ext_1')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
        };
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container, rerender, getByTestId } = render(
      <OfficePreview
        mimeType={XLSX_MIME}
        path="/team/external.xlsx"
        serverId="srv-1"
        shareToken="ext_tok_1"
      />,
    );

    // Automatically falls back to local preview using config.fileUrl even though srcUrl was not passed
    await waitFor(() => expect(container.textContent).toContain('external-fileurl-fallback-ok'));
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/api/onlyoffice/file/doc_tok_ext_1')),
    ).toBe(true);

    // Switching to another document resets forceLocal so ONLYOFFICE editor mounts when DocsAPI is available
    appendSpy.mockRestore();
    const docEditorSpy = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));
    installOnlyOfficeScriptLoadMock(docEditorSpy);

    rerender(
      <OfficePreview
        mimeType={XLSX_MIME}
        path="/team/second-doc.xlsx"
        serverId="srv-1"
        shareToken="ext_tok_1"
      />,
    );

    await waitFor(() => expect(getByTestId('onlyoffice-embedded-wrapper')).toBeTruthy());
    await waitFor(() => expect(docEditorSpy).toHaveBeenCalledTimes(1));
  });

  it('F7: refuses to downgrade authentication errors from ONLYOFFICE config to local srcUrl and renders safe unsupported fallback for .pptx', async () => {
    const srcUrlFetched = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        if (urlStr.includes('/onlyoffice/config') && urlStr.includes('forbidden.xlsx')) {
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ error: 'forbidden', reason: 'share_revoked' }),
            json: async () => ({ error: 'forbidden', reason: 'share_revoked' }),
          };
        }
        if (urlStr.includes('/onlyoffice/config') && urlStr.includes('slides.pptx')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              enabled: false,
              fallbackReason: 'onlyoffice_disabled',
              role: 'viewer',
              allowDownload: true,
              fileUrl: 'https://im.example.com/api/onlyoffice/file/pptx_tok?serverId=srv-1',
            }),
          };
        }
        srcUrlFetched(urlStr);
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0, 0]).buffer,
        };
      }),
    );

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { getByTestId, rerender } = render(
      <OfficePreview
        srcUrl="https://example.test/forbidden.xlsx"
        mimeType={XLSX_MIME}
        path="/team/forbidden.xlsx"
        serverId="srv-1"
      />,
    );

    await waitFor(() => expect(getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(srcUrlFetched).not.toHaveBeenCalled();

    // Now render a .pptx when ONLYOFFICE is disabled -> renders safe unsupported-local fallback with download link
    rerender(
      <OfficePreview
        mimeType="application/vnd.openxmlformats-officedocument.presentationml.presentation"
        path="/team/slides.pptx"
        serverId="srv-1"
      />,
    );

    await waitFor(() => expect(getByTestId('office-preview-unsupported-local')).toBeTruthy());
  });

  it('F6: isolates multi-share navigation across multiple servers and folders, preventing cross-server target leak and host WS fallback', async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        fetchedUrls.push(urlStr);
        if (urlStr.includes('/api/doc-shares/shared-with-me')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              shares: [
                {
                  id: 'share-1',
                  serverId: 'srv-1',
                  targetKind: 'folder',
                  targetPath: '/team/docs',
                  label: 'Docs Server 1',
                  shareMode: 'user',
                  role: 'editor',
                  allowDownload: true,
                  updatedAt: 1000,
                },
                {
                  id: 'share-2',
                  serverId: 'srv-2',
                  targetKind: 'folder',
                  targetPath: '/finance/reports',
                  label: 'Finance Server 2',
                  shareMode: 'user',
                  role: 'viewer',
                  allowDownload: false,
                  updatedAt: 2000,
                },
              ],
            }),
          };
        }
        if (urlStr.includes('/api/server/srv-1/doc-shares/browse')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              path: '/team/docs',
              role: 'editor',
              allowDownload: true,
              canManageShare: false,
              isOwner: false,
              entries: [
                { name: 'guide.docx', path: '/team/docs/guide.docx', isDir: false, role: 'editor' },
              ],
            }),
          };
        }
        if (urlStr.includes('/api/server/srv-2/doc-shares/browse')) {
          const isSub = urlStr.includes('subfolder');
          return {
            ok: true,
            status: 200,
            json: async () => ({
              path: isSub ? '/finance/reports/subfolder' : '/finance/reports',
              role: 'viewer',
              allowDownload: false,
              canManageShare: false,
              isOwner: false,
              entries: isSub
                ? [{ name: 'budget.docx', path: '/finance/reports/subfolder/budget.docx', isDir: false, role: 'viewer' }]
                : [
                    { name: 'q1.xlsx', path: '/finance/reports/q1.xlsx', isDir: false, role: 'viewer' },
                    { name: 'subfolder', path: '/finance/reports/subfolder', isDir: true, role: 'viewer' },
                  ],
            }),
          };
        }
        if (urlStr.includes('/onlyoffice/config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              enabled: false,
              role: 'viewer',
              allowDownload: false,
              fallbackReason: 'onlyoffice_disabled',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
        };
      }),
    );

    const { ExternalDocShareSpace } = await import('../../src/components/DocShareDialog.js');
    const { getByTestId, queryByText, findByText } = render(<ExternalDocShareSpace token="" />);

    // Initially loads share-1 on srv-1
    await findByText(/guide\.docx/);
    expect(fetchedUrls.some((u) => u.includes('/api/server/srv-1/doc-shares/browse'))).toBe(true);

    // Switch to share-2 on srv-2
    const tab2 = getByTestId('shared-tab-share-2');
    fireEvent.click(tab2);

    // Should load srv-2 folder entries and clear guide.docx
    await findByText(/q1\.xlsx/);
    expect(queryByText(/guide\.docx/)).toBeNull();
    expect(fetchedUrls.some((u) => u.includes('/api/server/srv-2/doc-shares/browse') && u.includes('%2Ffinance%2Freports'))).toBe(true);

    // Navigate to subfolder on srv-2
    const subfolderBtn = await findByText(/subfolder/);
    fireEvent.click(subfolderBtn);

    // Should browse /finance/reports/subfolder on srv-2 (NOT srv-1)
    await findByText(/budget\.docx/);
    expect(fetchedUrls.some((u) => u.includes('/api/server/srv-2/doc-shares/browse') && u.includes('subfolder'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('/api/server/srv-1/doc-shares/browse') && u.includes('subfolder'))).toBe(false);
  });
});

describe('OfficePreview config failure classification and isolation', () => {
  const source = 'https://example.test/download/local-file';
  beforeEach(() => {
    vi.resetModules(); vi.clearAllMocks();
    xlsxApi.html = '<table><tr><td>unavailable-office-local-cell</td></tr></table>';
    pdfjsApi.getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }) });
  });
  afterEach(() => {
    i18nMockState.overrides = null;
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function rejectConfig(status: number | null, body = 'not_found') {
    const api = await import('../../src/api.js');
    const error = status === null ? new TypeError('Failed to fetch') : new api.ApiError(status, JSON.stringify({ error: body }));
    return vi.spyOn(api, 'fetchOnlyOfficeConfig').mockRejectedValue(error);
  }

  it.each([404, 503, null])('locally renders XLSX when config fails with %s', async (status) => {
    await rejectConfig(status); installFetchStub();
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container, queryByTestId } = render(<OfficePreview serverId="s1" srcUrl={source} path="/repo/a.xlsx" mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />);
    await waitFor(() => expect(container.textContent).toContain('unavailable-office-local-cell'));
    expect(queryByTestId('office-preview-auth-error')).toBeNull();
    expect(container.textContent).not.toMatch(/API 404|not_found|Failed to fetch/);
  });

  it.each([404, null, 'disabled'] as const)('opens local PDF when config is %s', async (status) => {
    if (status === 'disabled') {
      const api = await import('../../src/api.js');
      vi.spyOn(api, 'fetchOnlyOfficeConfig').mockResolvedValue({ enabled: false } as any);
    } else await rejectConfig(status);
    installFetchStub(); installCreateObjectURL(vi.fn(() => 'blob:local-pdf'));
    installResizeObserver(320);
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container, queryByTestId } = render(<OfficePreview serverId="s1" srcUrl={source} path="/repo/a.pdf" mimeType="application/pdf" />);
    await waitFor(() => expect(pdfjsApi.getDocument).toHaveBeenCalledTimes(1));
    expect(pdfjsApi.getDocument.mock.calls[0]?.[0]).toMatchObject({ data: expect.any(Uint8Array) });
    expect(queryByTestId('office-preview-auth-error')).toBeNull();
    expect(container.textContent).not.toMatch(/API 404|not_found|Failed to fetch/);
  });

  it('offers localized unsupported-format/download controls on 404 without attempting a local binary fetch', async () => {
    await rejectConfig(404); const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container, getByTestId } = render(<OfficePreview serverId="s1" srcUrl={source} path="/repo/slides.pptx" mimeType="application/vnd.openxmlformats-officedocument.presentationml.presentation" />);
    await waitFor(() => expect(getByTestId('office-preview-unsupported-local')).toBeTruthy());
    expect(container.textContent).toContain('Local preview is not available for this format');
    expect(container.querySelector('a[download]')?.getAttribute('href')).toBe(source);
    expect(container.textContent).toContain('Download');
    expect(container.textContent).not.toMatch(/API 404|not_found/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403])('does not fall back or offer download for explicit %s denial', async (status) => {
    await rejectConfig(status, 'forbidden'); const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { getByTestId, container } = render(<OfficePreview serverId="s1" srcUrl={source} shareToken="expired" path="/repo/a.xlsx" mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />);
    await waitFor(() => expect(getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(container.querySelector('a[download]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses authoritative HTTP status rather than auth-shaped text in a 404 body', async () => {
    await rejectConfig(404, 'forbidden'); installFetchStub();
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container } = render(<OfficePreview serverId="s1" srcUrl={source} path="/repo/a.xlsx" mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />);
    await waitFor(() => expect(container.textContent).toContain('unavailable-office-local-cell'));
  });

  it.each(['web', 'native-mobile'])('falls back in %s without changing the renderer branch', async (platform) => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => platform === 'native-mobile' });
    await rejectConfig(404); installFetchStub();
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const { container } = render(<OfficePreview serverId="s1" srcUrl={source} path="/repo/a.xlsx" mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" />);
    await waitFor(() => expect(container.textContent).toContain('unavailable-office-local-cell'));
  });

  it('ignores a late 404 from the previous server/path while preserving a new 403 denial', async () => {
    const old = deferred<never>(); const api = await import('../../src/api.js');
    const config = vi.spyOn(api, 'fetchOnlyOfficeConfig').mockReturnValueOnce(old.promise).mockRejectedValue(new api.ApiError(403, 'forbidden'));
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const props = { srcUrl: source, path: '/repo/a.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    const view = render(<OfficePreview {...props} serverId="old-server" />);
    await waitFor(() => expect(config).toHaveBeenCalledTimes(1));
    view.rerender(<OfficePreview {...props} path="/repo/private.xlsx" serverId="new-server" shareToken="new-token" />);
    await waitFor(() => expect(view.getByTestId('office-preview-auth-error')).toBeTruthy());
    // A rejection from the cancelled request cannot enable the local fetch.
    old.reject(new api.ApiError(404, 'not_found'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(view.getByTestId('office-preview-auth-error')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores stale config success after a new document has fallen back', async () => {
    const old = deferred<any>(); const api = await import('../../src/api.js');
    const config = vi.spyOn(api, 'fetchOnlyOfficeConfig').mockReturnValueOnce(old.promise).mockRejectedValue(new api.ApiError(404, 'not_found'));
    installFetchStub();
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const props = { path: '/repo/a.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', serverId: 's1' };
    const view = render(<OfficePreview {...props} srcUrl={source + '/old'} />);
    await waitFor(() => expect(config).toHaveBeenCalledTimes(1));
    view.rerender(<OfficePreview {...props} path="/repo/b.xlsx" srcUrl={source + '/new'} />);
    await waitFor(() => expect(view.container.textContent).toContain('unavailable-office-local-cell'));
    old.resolve({ enabled: true, fileUrl: 'https://wrong.example/old', config: { document: { url: 'https://wrong.example/old' } } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(view.queryByTestId('onlyoffice-embedded-wrapper')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('wrong.example'))).toBe(false);
  });
});

describe('OfficePreview fallback document transitions', () => {
  beforeEach(() => {
    vi.resetModules(); vi.clearAllMocks();
    xlsxApi.html = '<table><tr><td>allowed-old-document</td></tr></table>';
  });
  afterEach(() => {
    i18nMockState.overrides = null;
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('rechecks permissions before fetching a new source after an earlier 404 fallback', async () => {
    const api = await import('../../src/api.js');
    const deny = deferred<never>();
    vi.spyOn(api, 'fetchOnlyOfficeConfig').mockRejectedValueOnce(new api.ApiError(404, 'not_found')).mockReturnValue(deny.promise);
    installFetchStub();
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const props = { serverId: 's1', path: '/old.xlsx', srcUrl: 'https://files.test/allowed', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    const view = render(<OfficePreview {...props} />);
    await waitFor(() => expect(view.container.textContent).toContain('allowed-old-document'));
    vi.mocked(fetch).mockClear();
    view.rerender(<OfficePreview {...props} serverId="s2" path="/private.xlsx" srcUrl="https://files.test/private" shareToken="revoked" />);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetch).not.toHaveBeenCalled();
    deny.reject(new api.ApiError(403, 'forbidden'));
    await waitFor(() => expect(view.getByTestId('office-preview-auth-error')).toBeTruthy());
    expect(fetch).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain('allowed-old-document');
  });

  it('aborts old local fetch and rejects its late bytes after a new file is rendered', async () => {
    const api = await import('../../src/api.js');
    vi.spyOn(api, 'fetchOnlyOfficeConfig').mockRejectedValue(new api.ApiError(404, 'not_found'));
    const oldBytes = deferred<ArrayBuffer>();
    let oldSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
      if (String(url).endsWith('/old')) {
        oldSignal = options?.signal as AbortSignal;
        return { ok: true, arrayBuffer: () => oldBytes.promise };
      }
      return { ok: true, arrayBuffer: async () => new Uint8Array([2]).buffer };
    });
    vi.stubGlobal('fetch', fetchMock);
    installCreateObjectURL(vi.fn(() => 'blob:transition-pdf')); installResizeObserver(320);
    pdfjsApi.getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }) });
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const props = { serverId: 's1', path: '/old.pdf', srcUrl: 'https://files.test/old', mimeType: 'application/pdf' };
    const view = render(<OfficePreview {...props} />);
    await waitFor(() => expect(oldSignal).toBeDefined());
    view.rerender(<OfficePreview {...props} path="/new.pdf" srcUrl="https://files.test/new" />);
    await waitFor(() => expect(pdfjsApi.getDocument).toHaveBeenCalled());
    expect(oldSignal!.aborted).toBe(true);
    oldBytes.resolve(new Uint8Array([1]).buffer);
    await new Promise(resolve => setTimeout(resolve, 0));
    for (const [options] of pdfjsApi.getDocument.mock.calls) expect([...options.data]).toEqual([2]);
  });

  it('shows bounded retryable error instead of infinite loading when config fails with no srcUrl, and mints tickets for disabled ONLYOFFICE cloud docs', async () => {
    const api = await import('../../src/api.js');
    const srvCfg = vi
      .spyOn(api, 'fetchOnlyOfficeConfig')
      .mockRejectedValueOnce(new api.ApiError(503, 'server_offline'))
      .mockResolvedValueOnce({ enabled: true, fileUrl: 'https://files.test/recovered.xlsx', config: undefined } as unknown as Awaited<ReturnType<typeof api.fetchOnlyOfficeConfig>>);
    installFetchStub();

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const view = render(
      <OfficePreview
        serverId="srv-off"
        path="/repo/budget.xlsx"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      />,
    );

    await waitFor(() => expect(view.getByTestId('office-preview-unavailable')).toBeTruthy());
    expect(view.container.textContent).not.toBe('…');

    fireEvent.click(view.getByTestId('office-preview-retry-onlyoffice'));
    await waitFor(() => expect(view.container.textContent).toContain('allowed-old-document'));
    expect(srvCfg).toHaveBeenCalledTimes(2);

    // CloudDoc with ONLYOFFICE disabled -> mints short-lived ticket for local fallback instead of stalling
    const mintSpy = vi.spyOn(api, 'mintCloudDocDownloadUrl').mockResolvedValue('https://files.test/api/cloud-docs/download/ticket-123');
    vi.spyOn(api, 'fetchCloudDocOnlyOfficeConfig').mockResolvedValueOnce({
      enabled: false,
      allowDownload: true,
    } as unknown as Awaited<ReturnType<typeof api.fetchCloudDocOnlyOfficeConfig>>);

    view.rerender(
      <OfficePreview
        cloudDocId="cdoc-local"
        path="Notes.xlsx"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      />,
    );
    await waitFor(() => expect(mintSpy).toHaveBeenCalledWith('cdoc-local', true));
    await waitFor(() => expect(view.container.textContent).toContain('allowed-old-document'));
  });

  it('uses localized office_preview.unavailable instead of English fallback for empty config errors and disabled no-URL responses', async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const zhCn = JSON.parse(readFileSync(resolve(testDir, '../../src/i18n/locales/zh-CN.json'), 'utf8')) as {
      office_preview: { unavailable: string };
    };
    expect(zhCn.office_preview.unavailable).toBeTruthy();
    i18nMockState.overrides = {
      'office_preview.unavailable': zhCn.office_preview.unavailable,
    };

    const api = await import('../../src/api.js');
    vi.spyOn(api, 'fetchOnlyOfficeConfig').mockRejectedValueOnce(new Error(''));

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    const view = render(
      <OfficePreview
        serverId="srv-empty-err"
        path="/repo/empty.xlsx"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      />,
    );

    await waitFor(() => expect(view.getByTestId('office-preview-unavailable')).toBeTruthy());
    expect(view.getByTestId('office-preview-unavailable').textContent).toContain(zhCn.office_preview.unavailable);
    expect(view.getByTestId('office-preview-unavailable').textContent).not.toContain('Preview service unavailable');
    expect(view.getByTestId('office-preview-unavailable').textContent).not.toContain('Document preview is currently unavailable');

    vi.spyOn(api, 'fetchCloudDocOnlyOfficeConfig').mockResolvedValueOnce({
      enabled: false,
      allowDownload: false,
    } as unknown as Awaited<ReturnType<typeof api.fetchCloudDocOnlyOfficeConfig>>);

    view.rerender(
      <OfficePreview
        cloudDocId="cdoc-disabled-nodl"
        path="Disabled.xlsx"
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      />,
    );

    await waitFor(() => expect(view.getByTestId('office-preview-unavailable')).toBeTruthy());
    expect(view.getByTestId('office-preview-unavailable').textContent).toContain(zhCn.office_preview.unavailable);
    expect(view.getByTestId('office-preview-unavailable').textContent).not.toContain('Document preview is currently unavailable');
  });

  it('keeps desktop ONLYOFFICE inline toolbar unchanged while exposing mobile <=600px single-row CSS hooks and icons', async () => {
    const api = await import('../../src/api.js');
    vi.spyOn(api, 'fetchCloudDocOnlyOfficeConfig').mockResolvedValueOnce({
      enabled: true,
      role: 'editor',
      canManageShare: true,
      allowDownload: true,
      scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
      config: {
        documentType: 'word',
        document: {
          title: 'Spec.docx',
          url: 'https://files.test/Spec.docx',
          fileType: 'docx',
          key: 'k1',
        },
        editorConfig: { mode: 'edit' },
      },
    } as unknown as Awaited<ReturnType<typeof api.fetchCloudDocOnlyOfficeConfig>>);

    const originalDocsApi = window.DocsAPI;
    const toolbarEditorSpy = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));
    const scriptSpy = installOnlyOfficeScriptLoadMock(toolbarEditorSpy);

    try {
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const view = render(
        <OfficePreview
          cloudDocId="cdoc-oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          onOpenShare={vi.fn()}
        />,
      );

      const toolbar = await waitFor(() => view.getByTestId('onlyoffice-toolbar'));
      expect(toolbar.style.padding).toBe('6px 12px');
      expect(toolbar.style.flexWrap).toBe('wrap');
      expect(toolbar.querySelector('.office-preview-toolbar-group')).toBeTruthy();
      expect(toolbar.querySelector('.office-preview-toolbar-actions')).toBeTruthy();

      for (const tid of [
        'onlyoffice-mode-view',
        'onlyoffice-mode-edit',
        'onlyoffice-open-share',
        'onlyoffice-download-link',
        'onlyoffice-fallback-btn',
        'onlyoffice-fullscreen-btn',
      ]) {
        const el = view.getByTestId(tid);
        expect(el.getAttribute('aria-label')).toBeTruthy();
        expect(el.querySelector('.office-preview-btn-icon svg')).toBeTruthy();
        expect(el.querySelector('.office-preview-btn-label')?.textContent).toBeTruthy();
      }

      const testDir = dirname(fileURLToPath(import.meta.url));
      const css = readStylesheetWithImports(resolve(testDir, '../../src/styles.css'));
      const media600Idx = css.indexOf('@media (max-width: 600px)');
      expect(media600Idx).toBeGreaterThan(-1);
      expect(css.slice(0, media600Idx)).toContain('.office-preview-btn-icon {\n  display: none;\n}');
      const mobileCss = css.slice(media600Idx);
      expect(mobileCss).toContain('flex-wrap: nowrap !important;');
      expect(mobileCss).toContain('.office-preview-toolbar-group,\n  .office-preview-toolbar-actions {\n    gap: 4px !important;\n    flex-wrap: nowrap !important;\n    white-space: nowrap;\n    flex: 0 0 auto;\n  }');
      expect(mobileCss).toContain('.office-preview-btn-label {\n    display: none;\n  }');
    } finally {
      window.DocsAPI = originalDocsApi;
      scriptSpy.mockRestore();
    }
  });

  it('recovers via real OfficePreview retry after prewarm onload lacked DocsAPI initialization (F2.A)', async () => {
    const {
      prewarmOnlyOfficeComponents,
      resetOnlyOfficePrewarm,
    } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;

    const publicUrl = 'https://onlyoffice-retry.test/onlyoffice';
    const scriptUrl = `${publicUrl}/web-apps/apps/api/documents/api.js`;
    const docEditorSpy = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/api/onlyoffice/status')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ enabled: true, publicUrl, scriptUrl }),
          json: async () => ({ enabled: true, publicUrl, scriptUrl }),
        };
      }
      if (u.includes('/onlyoffice/config')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            enabled: true,
            role: 'viewer',
            allowDownload: true,
            canManageShare: false,
            isOwner: false,
            mode: 'view',
            publicUrl,
            scriptUrl,
            docToken: 'tok_retry',
            config: {
              documentType: 'cell',
              document: { fileType: 'xlsx', key: 'k1', title: 'r.xlsx', url: 'https://f/r.xlsx', permissions: { edit: false, download: true } },
              editorConfig: { mode: 'view', callbackUrl: 'https://f/cb', user: { id: 'u1', name: 'U' } },
              token: 'jwt_r',
            },
          }),
          json: async () => ({
            enabled: true,
            role: 'viewer',
            allowDownload: true,
            canManageShare: false,
            isOwner: false,
            mode: 'view',
            publicUrl,
            scriptUrl,
            docToken: 'tok_retry',
            config: {
              documentType: 'cell',
              document: { fileType: 'xlsx', key: 'k1', title: 'r.xlsx', url: 'https://f/r.xlsx', permissions: { edit: false, download: true } },
              editorConfig: { mode: 'view', callbackUrl: 'https://f/cb', user: { id: 'u1', name: 'U' } },
              token: 'jwt_r',
            },
          }),
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    try {
      // 1. Prewarm loads script whose onload fires WITHOUT window.DocsAPI
      const warm = prewarmOnlyOfficeComponents();
      await waitFor(() => {
        expect(document.querySelector('script[data-onlyoffice-src]')).not.toBeNull();
      });
      const prewarmScript = document.querySelector('script[data-onlyoffice-src]') as HTMLScriptElement;
      prewarmScript.onload?.(new Event('load'));
      await warm;

      // 2. Mount real OfficePreview; first script load also fires onload without DocsAPI -> shows Retry UI
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const view = render(
        <OfficePreview
          serverId="srv-1"
          path="/docs/r.xlsx"
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        />,
      );

      await waitFor(() => {
        const s = document.querySelector('script[data-onlyoffice-src]') as HTMLScriptElement | null;
        expect(s).not.toBeNull();
        expect(s).not.toBe(prewarmScript);
      });
      const firstOpenScript = document.querySelector('script[data-onlyoffice-src]') as HTMLScriptElement;
      firstOpenScript.onload?.(new Event('load'));

      const retryBtn = await waitFor(() => view.getByTestId('office-preview-retry-onlyoffice'));
      expect(docEditorSpy).not.toHaveBeenCalled();

      // 3. Click Retry after DocsAPI becomes healthy -> fresh script loads and DocEditor mounts
      fireEvent.click(retryBtn);
      await waitFor(() => {
        const s = document.querySelector('script[data-onlyoffice-src]') as HTMLScriptElement | null;
        expect(s).not.toBeNull();
        expect(s).not.toBe(firstOpenScript);
      });
      (window as unknown as { DocsAPI: { DocEditor: typeof docEditorSpy } }).DocsAPI = { DocEditor: docEditorSpy };
      const recoveredScript = document.querySelector('script[data-onlyoffice-src]') as HTMLScriptElement;
      recoveredScript.onload?.(new Event('load'));

      await waitFor(() => expect(docEditorSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(view.getByTestId('onlyoffice-toolbar')).toBeTruthy());
    } finally {
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
    }
  });

  it('fires onOnlyOfficeOpened only on active instance events.onDocumentReady, never on constructor return, fallback, or stale/errored callbacks', async () => {
    const apiMod = await import('../../src/api.js');
    const cfgSpy = vi.spyOn(apiMod, 'fetchOnlyOfficeConfig');
    const origDocsApi = window.DocsAPI;
    const { resetOnlyOfficePrewarm } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
    let activeScriptSpy: ReturnType<typeof vi.spyOn> | null = null;

    type EditorCfg = {
      events?: {
        onDocumentReady?: (...args: unknown[]) => void;
        onError?: (...args: unknown[]) => void;
      };
    };

    try {
      // 1. ONLYOFFICE disabled on server -> onOnlyOfficeOpened must NOT fire
      cfgSpy.mockResolvedValueOnce({
        enabled: false,
        fallbackReason: 'onlyoffice_disabled',
        role: 'editor',
        allowDownload: true,
        canManageShare: false,
        isOwner: true,
        mode: 'view',
        fileUrl: 'https://files.test/README.md',
      } as unknown as Awaited<ReturnType<typeof apiMod.fetchOnlyOfficeConfig>>);
      vi.stubGlobal('fetch', vi.fn(async () => new Response('# hello', { status: 200 })));

      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const onOpenedDisabled = vi.fn();
      const v1 = render(
        <OfficePreview
          serverId="srv-1"
          path="/repo/README.md"
          mimeType="text/markdown"
          onOnlyOfficeOpened={onOpenedDisabled}
        />,
      );
      await waitFor(() => expect(v1.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(onOpenedDisabled).not.toHaveBeenCalled();
      v1.unmount();

      // 2. ONLYOFFICE enabled, but DocsAPI.DocEditor throws -> falls back locally and onOnlyOfficeOpened must NOT fire
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      cfgSpy.mockResolvedValueOnce({
        enabled: true,
        role: 'editor',
        allowDownload: true,
        canManageShare: false,
        isOwner: true,
        mode: 'edit',
        scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
        fileUrl: 'https://files.test/README.md',
        config: {
          documentType: 'word',
          document: { title: 'README.md', url: 'https://files.test/README.md', fileType: 'txt', key: 'k-throw' },
          editorConfig: { mode: 'edit' },
        },
      } as unknown as Awaited<ReturnType<typeof apiMod.fetchOnlyOfficeConfig>>);
      const throwEditor = vi.fn().mockImplementation(() => {
        throw new Error('DocEditor init failed');
      });
      activeScriptSpy = installOnlyOfficeScriptLoadMock(throwEditor);

      const onOpenedThrow = vi.fn();
      const v2 = render(
        <OfficePreview
          serverId="srv-1"
          path="/repo/README.md"
          mimeType="text/markdown"
          onOnlyOfficeOpened={onOpenedThrow}
        />,
      );
      await waitFor(() => expect(v2.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(throwEditor).toHaveBeenCalledTimes(1);
      expect(onOpenedThrow).not.toHaveBeenCalled();
      v2.unmount();
      activeScriptSpy.mockRestore();
      activeScriptSpy = null;

      // 3. Constructor returns WITHOUT emitting onDocumentReady -> onError before ready -> Use Local Preview fallback -> late onDocumentReady stays 0; then Retry -> real onDocumentReady fires once
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      const existingErrorSpy = vi.fn();
      const existingReadySpy = vi.fn();
      const makeOkCfg = (key: string) => ({
        enabled: true,
        role: 'editor',
        allowDownload: true,
        canManageShare: false,
        isOwner: true,
        mode: 'edit',
        scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
        fileUrl: 'https://files.test/README.md',
        config: {
          documentType: 'word',
          document: { title: 'README.md', url: 'https://files.test/README.md', fileType: 'txt', key },
          editorConfig: { mode: 'edit' },
          events: {
            onError: existingErrorSpy,
            onDocumentReady: existingReadySpy,
          },
        },
      } as unknown as Awaited<ReturnType<typeof apiMod.fetchOnlyOfficeConfig>>);

      cfgSpy.mockResolvedValueOnce(makeOkCfg('k-fail-async'));
      cfgSpy.mockResolvedValueOnce(makeOkCfg('k-retry-ok'));

      const capturedConfigs: EditorCfg[] = [];
      const destroySpy = vi.fn();
      const controlledEditor = vi.fn().mockImplementation((_id: string, cfg: EditorCfg) => {
        capturedConfigs.push(cfg);
        return { destroyEditor: destroySpy };
      });
      activeScriptSpy = installOnlyOfficeScriptLoadMock(controlledEditor);

      const onOpenedControlled = vi.fn();
      const v3 = render(
        <OfficePreview
          serverId="srv-1"
          path="/repo/README.md"
          mimeType="text/markdown"
          onOnlyOfficeOpened={onOpenedControlled}
        />,
      );
      await waitFor(() => expect(controlledEditor).toHaveBeenCalledTimes(1));
      // Constructor returned cleanly, yet onDocumentReady has NOT fired -> MUST NOT call onOnlyOfficeOpened
      expect(onOpenedControlled).not.toHaveBeenCalled();

      // Async download/convert error before ready + preserve existing events.onError
      const firstEvents = capturedConfigs[0]?.events;
      firstEvents?.onError?.({ data: { errorCode: -2 } });
      expect(existingErrorSpy).toHaveBeenCalledTimes(1);
      // Even if a stale onDocumentReady arrives on the errored instance, it must be ignored
      firstEvents?.onDocumentReady?.();
      expect(onOpenedControlled).not.toHaveBeenCalled();

      // Switch to Local Preview via toolbar -> unmounts embedded editor
      fireEvent.click(v3.getByTestId('onlyoffice-fallback-btn'));
      await waitFor(() => expect(v3.getByTestId('office-preview-text-fallback')).toBeTruthy());
      expect(destroySpy).toHaveBeenCalled();
      // Late onDocumentReady after fallback must stay 0
      firstEvents?.onDocumentReady?.();
      expect(onOpenedControlled).not.toHaveBeenCalled();

      // Retry ONLYOFFICE -> fresh instance mounts -> emits onDocumentReady twice -> fires onOnlyOfficeOpened ONCE
      fireEvent.click(v3.getByTestId('office-preview-retry-onlyoffice'));
      await waitFor(() => expect(controlledEditor).toHaveBeenCalledTimes(2));
      expect(onOpenedControlled).not.toHaveBeenCalled();
      const retryEvents = capturedConfigs[1]?.events;
      retryEvents?.onDocumentReady?.();
      retryEvents?.onDocumentReady?.();
      expect(existingReadySpy).toHaveBeenCalled();
      expect(onOpenedControlled).toHaveBeenCalledTimes(1);
      expect(onOpenedControlled).toHaveBeenCalledWith({ mode: 'edit', fileType: 'txt' });

      // 4. Document switch (rerender to OTHER.md) before late old ready, and unmount guard
      cfgSpy.mockResolvedValueOnce({
        ...makeOkCfg('k-other'),
        fileUrl: 'https://files.test/OTHER.md',
        config: {
          documentType: 'word',
          document: { title: 'OTHER.md', url: 'https://files.test/OTHER.md', fileType: 'txt', key: 'k-other' },
          editorConfig: { mode: 'edit' },
        },
      } as unknown as Awaited<ReturnType<typeof apiMod.fetchOnlyOfficeConfig>>);
      v3.rerender(
        <OfficePreview
          serverId="srv-1"
          path="/repo/OTHER.md"
          mimeType="text/markdown"
          onOnlyOfficeOpened={onOpenedControlled}
        />,
      );
      await waitFor(() => expect(controlledEditor).toHaveBeenCalledTimes(3));
      // Late ready from instance #2 (README.md) must NOT fire for OTHER.md
      retryEvents?.onDocumentReady?.();
      expect(onOpenedControlled).toHaveBeenCalledTimes(1);

      const thirdEvents = capturedConfigs[2]?.events;
      v3.unmount();
      // Late ready after unmount must NOT fire
      thirdEvents?.onDocumentReady?.();
      expect(onOpenedControlled).toHaveBeenCalledTimes(1);
    } finally {
      activeScriptSpy?.mockRestore();
      resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
      window.DocsAPI = origDocsApi;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('sends mobile=1 automatically on <=768px viewports, omits it on desktop, and marks has-mode-toggle only when editable', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    const origDocsApi = (window as unknown as { DocsAPI?: unknown }).DocsAPI;
    const requestedUrls: string[] = [];

    const setViewport = (width: number) => {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: width,
      });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes('max-width: 768px') ? width <= 768 : false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    };

    try {
      const docEditorSpy = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));
      installOnlyOfficeScriptLoadMock(docEditorSpy);
      const roleState = { role: 'editor' as 'editor' | 'viewer' };

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/onlyoffice/config')) {
            requestedUrls.push(url);
            const isView = url.includes('mode=view') || roleState.role === 'viewer';
            return {
              ok: true,
              status: 200,
              json: async () => ({
                enabled: true,
                role: roleState.role,
                allowDownload: true,
                canManageShare: roleState.role === 'editor',
                isOwner: roleState.role === 'editor',
                mode: isView ? 'view' : 'edit',
                publicUrl: 'https://im.example.com/onlyoffice',
                scriptUrl: 'https://im.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
                docToken: 'doc_tok_mobile',
                config: {
                  type: 'desktop',
                  documentType: url.includes('.pdf') ? 'pdf' : 'cell',
                  document: {
                    fileType: url.includes('.pdf') ? 'pdf' : 'xlsx',
                    key: `k_${requestedUrls.length}`,
                    title: url.includes('.pdf') ? 'spec.pdf' : 'budget.xlsx',
                    url: 'https://im.example.com/api/onlyoffice/file/doc_tok_mobile',
                    permissions: { edit: !isView && !url.includes('.pdf'), download: true },
                  },
                  editorConfig: {
                    mode: isView || url.includes('.pdf') ? 'view' : 'edit',
                    callbackUrl: 'https://im.example.com/api/onlyoffice/callback/doc_tok_mobile',
                    lang: 'en',
                    user: { id: 'u1', name: 'Alice' },
                  },
                  token: 'jwt_mobile',
                },
              }),
            };
          }
          return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0]).buffer };
        }),
      );

      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

      const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      // 1. Mobile viewport (375px) + Cloud Doc -> defaults to mode=view, sends mobile=1, bounds wrapper height, sets has-mode-toggle when editor, and allows manual switch to edit
      setViewport(375);
      const mobileCloud = render(
        <OfficePreview
          cloudDocId="cd-1"
          mimeType={xlsxMime}
          path="budget.xlsx"
          onOpenShare={vi.fn()}
        />,
      );
      await waitFor(() => expect(mobileCloud.getByTestId('onlyoffice-toolbar')).toBeTruthy());
      expect(requestedUrls[0]).toContain('/api/cloud-docs/cd-1/onlyoffice/config');
      expect(requestedUrls[0]).toContain('mode=view');
      expect(requestedUrls[0]).toContain('mobile=1');
      const mobileWrapper = mobileCloud.getByTestId('onlyoffice-embedded-wrapper') as HTMLElement;
      expect(mobileWrapper.style.minHeight).toBe('0px');
      expect(mobileWrapper.style.overflow).toBe('hidden');
      const mobileEditorWrap = mobileWrapper.querySelector('.office-preview-editor-wrap') as HTMLElement;
      expect(mobileEditorWrap.style.minHeight).toBe('0px');
      expect(mobileEditorWrap.style.overflow).toBe('hidden');
      expect(mobileCloud.getByTestId('onlyoffice-toolbar').classList.contains('has-mode-toggle')).toBe(true);
      expect(mobileCloud.getByTestId('onlyoffice-mode-view')).toBeTruthy();
      expect(mobileCloud.getByTestId('onlyoffice-mode-edit')).toBeTruthy();
      expect(mobileCloud.getByTestId('onlyoffice-open-share')).toBeTruthy();
      expect(mobileCloud.getByTestId('onlyoffice-download-link')).toBeTruthy();
      expect(mobileCloud.getByTestId('onlyoffice-fallback-btn')).toBeTruthy();
      expect(mobileCloud.getByTestId('onlyoffice-fullscreen-btn')).toBeTruthy();

      fireEvent.click(mobileCloud.getByTestId('onlyoffice-mode-edit'));
      await waitFor(() => expect(requestedUrls.length).toBeGreaterThanOrEqual(2));
      expect(requestedUrls[1]).toContain('/api/cloud-docs/cd-1/onlyoffice/config');
      expect(requestedUrls[1]).toContain('mode=edit');
      expect(requestedUrls[1]).toContain('mobile=1');
      mobileCloud.unmount();

      // 2. Mobile viewport (375px) + server file read-only viewer -> sends mobile=1 and mode=view, omits has-mode-toggle so read-only pill stays visible
      roleState.role = 'viewer';
      const mobileServerViewer = render(
        <OfficePreview
          serverId="srv-1"
          mimeType={xlsxMime}
          path="/shared/budget.xlsx"
          readOnly
        />,
      );
      await waitFor(() => expect(mobileServerViewer.getByTestId('onlyoffice-toolbar')).toBeTruthy());
      expect(requestedUrls[2]).toContain('/api/server/srv-1/onlyoffice/config');
      expect(requestedUrls[2]).toContain('mode=view');
      expect(requestedUrls[2]).toContain('mobile=1');
      expect(mobileServerViewer.getByTestId('onlyoffice-toolbar').classList.contains('has-mode-toggle')).toBe(false);
      mobileServerViewer.unmount();

      // 3. Mobile viewport (375px) + downloadable PDF -> opens directly in native PdfLocalPreview (no ONLYOFFICE toolbar or edit toggle)
      roleState.role = 'editor';
      const mobilePdfViewer = render(
        <OfficePreview
          serverId="srv-1"
          mimeType="application/pdf"
          path="/shared/spec.pdf"
        />,
      );
      await waitFor(() => expect(mobilePdfViewer.getByTestId('pdf-local-preview-host')).toBeTruthy());
      expect(requestedUrls[3]).toContain('mobile=1');
      expect(mobilePdfViewer.queryByTestId('onlyoffice-toolbar')).toBeNull();
      expect(mobilePdfViewer.queryByTestId('onlyoffice-embedded-wrapper')).toBeNull();
      mobilePdfViewer.unmount();

      // 4. Desktop viewport (1280px) -> defaults to mode=edit and does NOT send mobile=1
      roleState.role = 'editor';
      setViewport(1280);
      const desktopView = render(
        <OfficePreview
          serverId="srv-1"
          mimeType={xlsxMime}
          path="/shared/budget.xlsx"
        />,
      );
      await waitFor(() => expect(desktopView.getByTestId('onlyoffice-toolbar')).toBeTruthy());
      expect(requestedUrls[4]).toContain('/api/server/srv-1/onlyoffice/config');
      expect(requestedUrls[4]).toContain('mode=edit');
      expect(requestedUrls[4]).not.toContain('mobile=1');
      desktopView.unmount();
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origInnerWidth,
      });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
      (window as unknown as { DocsAPI?: unknown }).DocsAPI = origDocsApi;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('routes CloudDoc ONLYOFFICE toolbar download through downloadCloudDocApi and ignores AbortError cancellation', async () => {
    const api = await import('../../src/api.js');
    vi.spyOn(api, 'fetchCloudDocOnlyOfficeConfig').mockResolvedValueOnce({
      enabled: true,
      role: 'viewer',
      canManageShare: false,
      allowDownload: true,
      scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
      config: {
        documentType: 'word',
        document: {
          title: 'CancelCheck.docx',
          url: 'https://files.test/CancelCheck.docx',
          fileType: 'docx',
          key: 'k-cancel',
        },
        editorConfig: { mode: 'view' },
      },
    } as unknown as Awaited<ReturnType<typeof api.fetchCloudDocOnlyOfficeConfig>>);
    const dlSpy = vi.spyOn(api, 'downloadCloudDocApi').mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));

    const originalDocsApi = window.DocsAPI;
    const scriptSpy = installOnlyOfficeScriptLoadMock(vi.fn(() => ({ destroyEditor: vi.fn() })));
    try {
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const view = render(
        <OfficePreview
          cloudDocId="cdoc-cancel"
          path="CancelCheck.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />,
      );
      const btn = await waitFor(() => view.getByTestId('onlyoffice-download-link'));
      fireEvent.click(btn);
      await waitFor(() => expect(dlSpy).toHaveBeenCalledWith('cdoc-cancel', 'CancelCheck.docx'));
      expect(view.queryByTestId('office-preview-error')).toBeNull();
      expect(view.container.textContent).not.toContain('Aborted');
    } finally {
      scriptSpy.mockRestore();
      window.DocsAPI = originalDocsApi;
      vi.restoreAllMocks();
    }
  });

  it('toggles .is-fullscreen on mobile/desktop and syncs .office-preview-editor-host inverse zoom on UI_SCALE_EVENT and resize', async () => {
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    const origDocsApi = window.DocsAPI;
    const { applyUiScale, UI_SCALE_EVENT } = await import('../../src/ui-scale.js');
    const api = await import('../../src/api.js');

    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('max-width: 768px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    vi.spyOn(api, 'fetchCloudDocOnlyOfficeConfig').mockResolvedValue({
      enabled: true,
      role: 'editor',
      canManageShare: false,
      allowDownload: true,
      mode: 'view',
      scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
      config: {
        documentType: 'cell',
        document: { title: 'stats.xlsx', url: 'https://files.test/stats.xlsx', fileType: 'xlsx', key: 'k-zoom' },
        editorConfig: { mode: 'view' },
      },
    } as unknown as Awaited<ReturnType<typeof api.fetchCloudDocOnlyOfficeConfig>>);

    const scriptSpy = installOnlyOfficeScriptLoadMock(vi.fn(() => ({ destroyEditor: vi.fn() })));
    let boxSize = { width: 390, height: 700 };
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList?.contains('office-preview-editor-wrap')) {
        return { x: 0, y: 0, left: 0, top: 0, right: boxSize.width, bottom: boxSize.height, width: boxSize.width, height: boxSize.height, toJSON: () => ({}) } as DOMRect;
      }
      return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
    });

    try {
      applyUiScale(75);
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const view = render(
        <OfficePreview
          cloudDocId="cdoc-zoom"
          path="stats.xlsx"
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        />,
      );

      const wrapper = await waitFor(() => view.getByTestId('onlyoffice-embedded-wrapper') as HTMLElement);
      const host = view.getByTestId('onlyoffice-editor-host') as HTMLElement;
      const readHostZoom = () => (host.style as unknown as { zoom?: string }).zoom || host.style.getPropertyValue('zoom');

      expect(wrapper.classList.contains('is-fullscreen')).toBe(false);
      expect(wrapper.style.minHeight).toBe('0px');
      await waitFor(() => expect(host.style.getPropertyValue('width')).toBe('390px'));
      expect(readHostZoom()).toBe('1.333333');
      expect(host.style.getPropertyValue('height')).toBe('700px');

      // Toggle fullscreen -> adds .is-fullscreen and updates dimensions for fullscreen box
      boxSize = { width: 390, height: 812 };
      fireEvent.click(view.getByTestId('onlyoffice-fullscreen-btn'));
      await waitFor(() => expect(wrapper.classList.contains('is-fullscreen')).toBe(true));
      expect(wrapper.style.minHeight).toBe('var(--vvh, 100%)');
      await waitFor(() => expect(host.style.getPropertyValue('height')).toBe('812px'));

      // Live UI_SCALE_EVENT to 125% updates inverse zoom and dimensions immediately
      applyUiScale(125);
      boxSize = { width: 390, height: 799 };
      window.dispatchEvent(new CustomEvent(UI_SCALE_EVENT, { detail: { scale: 125 } }));
      expect(readHostZoom()).toBe('0.8');
      expect(host.style.getPropertyValue('height')).toBe('799px');

      // Live window resize updates dimensions cleanly
      boxSize = { width: 844, height: 358 };
      window.dispatchEvent(new Event('resize'));
      expect(host.style.getPropertyValue('width')).toBe('844px');
      expect(host.style.getPropertyValue('height')).toBe('358px');

      // Returning to 100% clears inline overrides cleanly
      applyUiScale(100);
      window.dispatchEvent(new CustomEvent(UI_SCALE_EVENT, { detail: { scale: 100 } }));
      expect(readHostZoom()).toBe('');
      expect(host.style.getPropertyValue('width')).toBe('');
      expect(host.style.getPropertyValue('height')).toBe('');

      // Exiting fullscreen restores embedded mode cleanly
      fireEvent.click(view.getByTestId('onlyoffice-fullscreen-btn'));
      await waitFor(() => expect(wrapper.classList.contains('is-fullscreen')).toBe(false));
      expect(wrapper.style.minHeight).toBe('0px');
    } finally {
      applyUiScale(100);
      rectSpy.mockRestore();
      scriptSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: origMatchMedia });
      window.DocsAPI = origDocsApi;
      vi.restoreAllMocks();
    }
  });

  it('installs zoom guards on ONLYOFFICE wrapper and same-origin editor iframe while preserving inner canvas zoom', async () => {
    const origDocsApi = window.DocsAPI;
    let iframeDoc: Document | null = null;

    const api = await import('../../src/api.js');
    vi.spyOn(api, 'fetchCloudDocOnlyOfficeConfig').mockResolvedValue({
      enabled: true,
      role: 'editor',
      canManageShare: false,
      allowDownload: true,
      mode: 'edit',
      scriptUrl: 'https://onlyoffice.test/web-apps/apps/api/documents/api.js',
      config: {
        documentType: 'word',
        document: { title: 'notes.docx', url: 'https://files.test/notes.docx', fileType: 'docx', key: 'k-zoom-guard' },
        editorConfig: { mode: 'edit' },
      },
    } as unknown as Awaited<ReturnType<typeof api.fetchCloudDocOnlyOfficeConfig>>);

    const scriptSpy = installOnlyOfficeScriptLoadMock(
      vi.fn((holderId: string) => {
        const editorHostEl = document.getElementById(holderId);
        if (editorHostEl) {
          const iframe = document.createElement('iframe');
          editorHostEl.appendChild(iframe);
          iframeDoc = iframe.contentDocument!;
          iframeDoc.open();
          iframeDoc.write('<!doctype html><html><body><canvas id="canvas"></canvas></body></html>');
          iframeDoc.close();
        }
        return { destroyEditor: vi.fn() };
      }),
    );

    const outerWheel = vi.fn();
    const outerWrap = document.createElement('div');
    outerWrap.addEventListener('wheel', outerWheel);
    document.body.appendChild(outerWrap);

    try {
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const view = render(
        <OfficePreview
          cloudDocId="cdoc-zoom-guard"
          path="notes.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />,
        { container: outerWrap },
      );

      const wrapper = await waitFor(() => view.getByTestId('onlyoffice-embedded-wrapper') as HTMLElement);
      await waitFor(() => expect(iframeDoc?.getElementById('canvas')).toBeTruthy());

      // Outer wrapper blocks Ctrl+wheel propagation
      const wrapperZoomWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 });
      wrapper.dispatchEvent(wrapperZoomWheel);
      expect(wrapperZoomWheel.defaultPrevented).toBe(true);
      expect(outerWheel).not.toHaveBeenCalled();

      // Normal wheel still bubbles
      const wrapperNormalWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
      wrapper.dispatchEvent(wrapperNormalWheel);
      expect(wrapperNormalWheel.defaultPrevented).toBe(false);
      expect(outerWheel).toHaveBeenCalledTimes(1);

      // Same-origin ONLYOFFICE iframe canvas sees defaultPrevented=false first, then iframe guard cancels browser zoom
      const canvas = iframeDoc!.getElementById('canvas')!;
      let innerSawPrevented: boolean | null = null;
      canvas.addEventListener('wheel', (e) => {
        innerSawPrevented = e.defaultPrevented;
      });
      const iframeZoomWheel = new iframeDoc!.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      canvas.dispatchEvent(iframeZoomWheel);
      expect(innerSawPrevented).toBe(false);
      expect(iframeZoomWheel.defaultPrevented).toBe(true);
    } finally {
      outerWrap.remove();
      scriptSpy.mockRestore();
      window.DocsAPI = origDocsApi;
      vi.restoreAllMocks();
    }
  });

  it('installs zoom guard on standalone local OfficePreview even when content mounts asynchronously after delayed fetch', async () => {
    let resolveFetch!: (val: { ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }) => void;
    const delayedFetchPromise = new Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>((res) => {
      resolveFetch = res;
    });
    vi.stubGlobal('fetch', vi.fn(() => delayedFetchPromise));

    const outerWheel = vi.fn();
    const outerWrap = document.createElement('div');
    outerWrap.addEventListener('wheel', outerWheel);
    document.body.appendChild(outerWrap);

    try {
      const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
      const view = render(
        <OfficePreview
          srcUrl="https://example.test/delayed-notes.txt"
          mimeType="text/plain"
          path="/docs/delayed-notes.txt"
        />,
        { container: outerWrap },
      );

      // Initially still loading (`data === null`): real preview container has not mounted yet.
      expect(view.container.textContent).toContain('…');

      // Now complete the async fetch so the local preview DOM root mounts post-initial-render.
      const encoded = new TextEncoder().encode('hello delayed zoom guard').buffer;
      resolveFetch({
        ok: true,
        status: 200,
        arrayBuffer: async () => encoded,
      });

      await waitFor(() => expect(view.container.textContent).toContain('hello delayed zoom guard'));
      const preEl = view.container.querySelector('pre')!;

      const ctrlWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120 });
      preEl.dispatchEvent(ctrlWheel);
      expect(ctrlWheel.defaultPrevented).toBe(true);
      expect(outerWheel).not.toHaveBeenCalled();

      const normalWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 80 });
      preEl.dispatchEvent(normalWheel);
      expect(normalWheel.defaultPrevented).toBe(false);
      expect(outerWheel).toHaveBeenCalledTimes(1);
    } finally {
      outerWrap.remove();
      vi.restoreAllMocks();
    }
  });
});

describe('OfficePreview — ONLYOFFICE 10.0 mobile PDF toolbarNoTabs sanitization', () => {
  afterEach(async () => {
    cleanup();
    const { resetOnlyOfficePrewarm } = await import('../../src/onlyoffice-preload.js');
    resetOnlyOfficePrewarm({ clearScriptCache: true, removeDomNodes: true });
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      label: 'legacy server PDF with document.fileType only (no top-level documentType)',
      path: '/team/report.pdf',
      mimeType: 'application/pdf',
      topLevel: {},
      rawConfig: {
        type: 'desktop',
        document: {
          fileType: 'pdf',
          key: 'pdf_key_1',
          title: 'report.pdf',
          url: 'https://im.example.com/api/onlyoffice/file/pdf_tok_1',
          permissions: { edit: false, download: true, print: true, copy: true, review: false, comment: false },
        },
        editorConfig: {
          mode: 'view',
          callbackUrl: 'https://im.example.com/api/onlyoffice/callback/pdf_tok_1',
          lang: 'en',
          user: { id: 'u1', name: 'Alice' },
          customization: {
            forcesave: true,
            compactHeader: true,
            compactToolbar: true,
            toolbarNoTabs: true,
            hideRightMenu: true,
          },
        },
        token: 'jwt_pdf_keep_1',
      },
      expectToolbarNoTabs: undefined,
    },
    {
      label: 'legacy server PDF with uppercase top-level documentType only',
      path: '/team/report-upper.pdf',
      mimeType: 'application/pdf',
      topLevel: {},
      rawConfig: {
        type: 'desktop',
        documentType: 'PDF',
        document: {
          fileType: '',
          key: 'pdf_key_2',
          title: 'report-upper.pdf',
          url: 'https://im.example.com/api/onlyoffice/file/pdf_tok_2',
          permissions: { edit: false, download: true, print: true, copy: true, review: false, comment: false },
        },
        editorConfig: {
          mode: 'view',
          callbackUrl: 'https://im.example.com/api/onlyoffice/callback/pdf_tok_2',
          lang: 'en',
          user: { id: 'u1', name: 'Alice' },
          customization: {
            forcesave: true,
            compactToolbar: true,
            toolbarNoTabs: true,
            toolbarHideFileName: true,
          },
        },
        token: 'jwt_pdf_keep_2',
      },
      expectToolbarNoTabs: undefined,
    },
    {
      label: 'legacy server PDF relying on top-level response fileType fallback',
      path: '/team/report-fallback.pdf',
      mimeType: 'application/pdf',
      topLevel: { fileType: 'PDF' },
      rawConfig: {
        type: 'desktop',
        document: {
          key: 'pdf_key_3',
          title: 'report-fallback.pdf',
          url: 'https://im.example.com/api/onlyoffice/file/pdf_tok_3',
          permissions: { edit: false, download: true, print: true, copy: true, review: false, comment: false },
        },
        editorConfig: {
          mode: 'view',
          callbackUrl: 'https://im.example.com/api/onlyoffice/callback/pdf_tok_3',
          lang: 'en',
          user: { id: 'u1', name: 'Alice' },
          customization: {
            forcesave: true,
            compactToolbar: true,
            toolbarNoTabs: true,
          },
        },
        token: 'jwt_pdf_keep_3',
      },
      expectToolbarNoTabs: undefined,
    },
    {
      label: 'non-PDF docx retains toolbarNoTabs: true unchanged',
      path: '/team/spec.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      topLevel: { fileType: 'docx', documentType: 'word' },
      rawConfig: {
        type: 'desktop',
        documentType: 'word',
        document: {
          fileType: 'docx',
          key: 'docx_key_1',
          title: 'spec.docx',
          url: 'https://im.example.com/api/onlyoffice/file/docx_tok_1',
          permissions: { edit: false, download: true, print: true, copy: true, review: false, comment: false },
        },
        editorConfig: {
          mode: 'view',
          callbackUrl: 'https://im.example.com/api/onlyoffice/callback/docx_tok_1',
          lang: 'en',
          user: { id: 'u1', name: 'Alice' },
          customization: {
            forcesave: true,
            compactToolbar: true,
            toolbarNoTabs: true,
            hideRightMenu: true,
          },
        },
        token: 'jwt_docx_keep_1',
      },
      expectToolbarNoTabs: true,
    },
  ])('handles $label', async ({ path, mimeType, topLevel, rawConfig, expectToolbarNoTabs }) => {
    const docEditorSpy = vi.fn().mockImplementation(() => ({ destroyEditor: vi.fn() }));
    installOnlyOfficeScriptLoadMock(docEditorSpy);
    const originalSnapshot = structuredClone(rawConfig);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/onlyoffice/config')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              enabled: true,
              role: 'viewer',
              allowDownload: true,
              mode: 'view',
              publicUrl: 'https://im.example.com/onlyoffice',
              scriptUrl: 'https://im.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
              ...topLevel,
              config: rawConfig,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0, 0]).buffer,
        };
      }),
    );

    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');
    render(
      <OfficePreview
        path={path}
        mimeType={mimeType}
        serverId="srv-1"
      />,
    );

    await waitFor(() => expect(docEditorSpy).toHaveBeenCalledTimes(1));
    const passedConfig = docEditorSpy.mock.calls[0]?.[1] as {
      token?: string;
      editorConfig?: { customization?: Record<string, unknown> };
    };
    expect(passedConfig.token).toBe(rawConfig.token);
    expect(passedConfig.editorConfig?.customization?.toolbarNoTabs).toBe(expectToolbarNoTabs);
    if (expectToolbarNoTabs === undefined) {
      expect('toolbarNoTabs' in (passedConfig.editorConfig?.customization ?? {})).toBe(false);
    }
    expect(passedConfig.editorConfig?.customization?.compactToolbar).toBe(true);
    // Input rawConfig must never be mutated in place
    expect(rawConfig).toEqual(originalSnapshot);
  });
});
