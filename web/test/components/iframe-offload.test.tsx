/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_TASK_MODE_MSG } from '@shared/global-task-mode.js';

const mocks = vi.hoisted(() => ({
  cloudDocSubHandlers: new Map<string, (ev: unknown) => void>(),
  createSafeHtmlPreviewDocument: vi.fn((content: string | null | undefined) => (
    typeof content === 'string'
      ? { status: 'ok' as const, srcDoc: `<html><body>${content}</body></html>` }
      : { status: 'unavailable' as const }
  )),
  openLocalTcpTunnel: vi.fn(),
  closeLocalTcpTunnel: vi.fn(async () => {}),
  navigateLocalTcpTunnel: vi.fn(async () => {}),
  subscribeLocalTcpTunnelClosed: vi.fn(() => () => {}),
  requestLocalTcpTunnelTicket: vi.fn(async () => ({ ticket: 'tkt', expiresAt: Date.now() + 60_000 })),
  loadOnlyOfficeScript: vi.fn<() => Promise<void>>(),
  releaseCloudDocEditorSession: vi.fn(async () => {}),
  docxRenderAsync: vi.fn(async (_data: ArrayBuffer, body: HTMLElement) => {
    body.innerHTML = '<p>Cached DOCX body</p>';
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOpts?: string | Record<string, unknown>) => (
      typeof fallbackOrOpts === 'string' ? fallbackOrOpts : key
    ),
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../src/util/html-safe-preview.js', () => ({
  createSafeHtmlPreviewDocument: (...args: unknown[]) => mocks.createSafeHtmlPreviewDocument(...args as [string | null | undefined]),
}));

vi.mock('../../src/local-tcp-tunnel.js', () => ({
  isLocalTcpTunnelSupported: () => true,
  openLocalTcpTunnel: (...args: unknown[]) => mocks.openLocalTcpTunnel(...args),
  closeLocalTcpTunnel: (...args: unknown[]) => mocks.closeLocalTcpTunnel(...args),
  navigateLocalTcpTunnel: (...args: unknown[]) => mocks.navigateLocalTcpTunnel(...args),
  subscribeLocalTcpTunnelClosed: (...args: unknown[]) => mocks.subscribeLocalTcpTunnelClosed(...args),
}));

vi.mock('../../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api.js')>();
  return {
    ...actual,
    buildLocalTcpTunnelWsUrl: () => 'wss://im.example/ws/tunnel',
    requestLocalTcpTunnelTicket: (...args: unknown[]) => mocks.requestLocalTcpTunnelTicket(...args),
    releaseCloudDocEditorSession: (...args: unknown[]) => mocks.releaseCloudDocEditorSession(...args as [string, string, boolean?]),
  };
});

vi.mock('../../src/onlyoffice-preload.js', () => ({
  loadOnlyOfficeScript: (...args: unknown[]) => mocks.loadOnlyOfficeScript(...args),
}));

vi.mock('../../src/global-task-mode-store.js', () => ({
  globalTaskModeStore: {
    subscribeCloudDoc: vi.fn((docId: string, _meta: unknown, listener: (ev: unknown) => void) => {
      mocks.cloudDocSubHandlers.set(docId, listener);
      return () => {
        if (mocks.cloudDocSubHandlers.get(docId) === listener) {
          mocks.cloudDocSubHandlers.delete(docId);
        }
      };
    }),
  },
}));

vi.mock('docx-preview', () => ({
  renderAsync: (...args: unknown[]) => mocks.docxRenderAsync(...args as [ArrayBuffer, HTMLElement]),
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

function makeTestDocToken(docVersion: number): string {
  const b64 = (obj: Record<string, unknown>) => btoa(JSON.stringify(obj)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ type: 'onlyoffice-cloud-doc', docVersion })}.sig`;
}

function installResizeObserver(): void {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  });
}

describe('FloatingPanel minimize preservation & explicit iframe offload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cloudDocSubHandlers.clear();
    installResizeObserver();
    mocks.loadOnlyOfficeScript.mockResolvedValue(undefined);
    mocks.openLocalTcpTunnel.mockResolvedValue({
      tunnelId: 'tun-1',
      localPort: 45123,
      previewUrl: 'http://127.0.0.1:45123/',
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { DocsAPI?: unknown }).DocsAPI;
  });

  it('re-exports the exact FloatingPanelMinimizedContext and useFloatingPanelMinimized from floating-panel-context and defaults to false outside FloatingPanel', async () => {
    const floatingPanelMod = await import('../../src/components/FloatingPanel.js');
    const contextMod = await import('../../src/components/floating-panel-context.js');
    const { HtmlSafePreview } = await import('../../src/components/HtmlSafePreview.js');

    expect(floatingPanelMod.FloatingPanelMinimizedContext).toBe(contextMod.FloatingPanelMinimizedContext);
    expect(floatingPanelMod.useFloatingPanelMinimized).toBe(contextMod.useFloatingPanelMinimized);

    let observedMinimized: boolean | undefined;
    function Probe() {
      observedMinimized = contextMod.useFloatingPanelMinimized();
      return null;
    }
    render(<Probe />);
    expect(observedMinimized).toBe(false);

    // Default outside FloatingPanel renders live iframe rather than offloaded placeholder.
    const view = render(<HtmlSafePreview path="/standalone.html" content="<h1>Standalone</h1>" />);
    expect(view.container.querySelector('iframe.html-safe-preview-frame')).not.toBeNull();
  });

function spyIframeBlankConnected(frame: HTMLIFrameElement): boolean[] {
  const connectedOnBlank: boolean[] = [];
  const origDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!;
  Object.defineProperty(frame, 'src', {
    configurable: true,
    get() {
      return origDesc.get!.call(this);
    },
    set(value: string) {
      if (value === 'about:blank') {
        connectedOnBlank.push(this.isConnected);
      }
      origDesc.set!.call(this, value);
    },
  });
  return connectedOnBlank;
}

  it('preserves live mounted iframes and editor state on FloatingPanel minimize/restore with zero reload', async () => {
    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { HtmlSafePreview } = await import('../../src/components/HtmlSafePreview.js');
    const { LocalWebPreviewPanel } = await import('../../src/components/LocalWebPreviewPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    // 1. HtmlSafePreview: exact same iframe DOM node preserved across minimize -> restore
    const htmlView = render(
      <FloatingPanel id="keep-html" title="demo.html" onClose={() => {}} minimized={false}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" />
      </FloatingPanel>,
    );
    const htmlFrame = htmlView.container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement;
    expect(htmlFrame).not.toBeNull();
    htmlView.rerender(
      <FloatingPanel id="keep-html" title="demo.html" onClose={() => {}} minimized={true}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" />
      </FloatingPanel>,
    );
    expect(htmlView.container.querySelector('iframe.html-safe-preview-frame')).toBe(htmlFrame);
    expect(htmlView.queryByTestId('html-safe-preview-offloaded')).toBeNull();
    htmlView.rerender(
      <FloatingPanel id="keep-html" title="demo.html" onClose={() => {}} minimized={false}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" />
      </FloatingPanel>,
    );
    expect(htmlView.container.querySelector('iframe.html-safe-preview-frame')).toBe(htmlFrame);
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);
    htmlView.unmount();

    // 2. LocalWebPreviewPanel: exact same iframe DOM node & tunnel preserved across minimize -> restore
    const localView = render(
      <FloatingPanel id="keep-local" title="Local Preview" onClose={() => {}} minimized={false}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} />
      </FloatingPanel>,
    );
    const localFrame = await waitFor(() => {
      const el = localView.container.querySelector('iframe');
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    localView.rerender(
      <FloatingPanel id="keep-local" title="Local Preview" onClose={() => {}} minimized={true}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} />
      </FloatingPanel>,
    );
    expect(localView.container.querySelector('iframe')).toBe(localFrame);
    expect(localView.queryByTestId('local-web-preview-offloaded')).toBeNull();
    localView.rerender(
      <FloatingPanel id="keep-local" title="Local Preview" onClose={() => {}} minimized={false}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} />
      </FloatingPanel>,
    );
    expect(localView.container.querySelector('iframe')).toBe(localFrame);
    expect(mocks.openLocalTcpTunnel).toHaveBeenCalledTimes(1);
    expect(mocks.closeLocalTcpTunnel).not.toHaveBeenCalled();
    localView.unmount();

    // 3. OfficePreview (ONLYOFFICE): DocEditor stays mounted, zero destroy, zero config refetch
    const destroySpy = vi.fn();
    let ooInstances = 0;
    let ooConfigFetches = 0;
    class FakeDocEditor {
      constructor() { ooInstances += 1; }
      destroyEditor = destroySpy;
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = { DocEditor: FakeDocEditor };
    const ooPayload = {
      enabled: true,
      engine: 'onlyoffice' as const,
      mode: 'edit' as const,
      allowDownload: true,
      publicUrl: 'https://docs.example.com/onlyoffice',
      scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
      fileUrl: 'https://docs.example.com/file.docx',
      docToken: makeTestDocToken(1),
      editorSessionKey: 'keep-oo-1',
      config: { document: { fileType: 'docx', title: 'Spec.docx', key: 'keep-oo-1' } },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        ooConfigFetches += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify(ooPayload), json: async () => ooPayload };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));
    const ooView = render(
      <FloatingPanel id="keep-oo" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_keep_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    await waitFor(() => expect(ooInstances).toBe(1));
    ooView.rerender(
      <FloatingPanel id="keep-oo" title="Spec.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_keep_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(destroySpy).not.toHaveBeenCalled();
    expect(ooView.queryByTestId('onlyoffice-editor-holder')).not.toBeNull();
    expect(ooView.queryByTestId('office-preview-offloaded')).toBeNull();
    ooView.rerender(
      <FloatingPanel id="keep-oo" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_keep_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(ooInstances).toBe(1);
    expect(ooConfigFetches).toBe(1);
    expect(destroySpy).not.toHaveBeenCalled();
    ooView.unmount();

    // 4. OfficePreview (Collabora): exact same iframe node stays mounted, zero resubmit/refetch
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    let collabFetches = 0;
    const collabPayload = {
      enabled: true,
      engine: 'collabora' as const,
      role: 'editor',
      allowDownload: true,
      canManageShare: true,
      isOwner: true,
      mode: 'edit' as const,
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/cloud-docs/onlyoffice/file/tok',
      fileType: 'docx',
      documentType: 'word',
      editorSessionToken: 'sess-keep-collab',
      wopiSrc: 'https://im.example.com/api/wopi/files/cd_keep_c1',
      wopiAccessToken: 'tok-keep-c1',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Fcd_keep_c1',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        collabFetches += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify(collabPayload), json: async () => collabPayload };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));
    const collabView = render(
      <FloatingPanel id="keep-collab" title="Collab.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_keep_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    const collabFrame = await waitFor(() => collabView.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    collabView.rerender(
      <FloatingPanel id="keep-collab" title="Collab.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_keep_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(collabView.queryByTestId('collabora-wopi-iframe')).toBe(collabFrame);
    expect(collabView.queryByTestId('office-preview-offloaded')).toBeNull();
    collabView.rerender(
      <FloatingPanel id="keep-collab" title="Collab.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_keep_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(collabView.queryByTestId('collabora-wopi-iframe')).toBe(collabFrame);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(collabFetches).toBe(1);
    collabView.unmount();

    // 5. DocxPreview fallback: exact same iframe DOM node preserved, zero re-parse
    const docxBytes = new TextEncoder().encode('fake-docx-bytes').buffer;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => docxBytes })));
    const docxView = render(
      <FloatingPanel id="keep-docx" title="Local.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    const docxFrame = await waitFor(() => docxView.getByTestId('docx-preview-frame') as HTMLIFrameElement);
    docxView.rerender(
      <FloatingPanel id="keep-docx" title="Local.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(docxView.queryByTestId('docx-preview-frame')).toBe(docxFrame);
    expect(docxView.queryByTestId('docx-preview-offloaded')).toBeNull();
    docxView.rerender(
      <FloatingPanel id="keep-docx" title="Local.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        />
      </FloatingPanel>,
    );
    expect(docxView.queryByTestId('docx-preview-frame')).toBe(docxFrame);
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);
  });

  it('offloads HtmlSafePreview iframe when offloaded prop is set and remounts cached srcDoc without re-sanitizing', async () => {
    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { HtmlSafePreview } = await import('../../src/components/HtmlSafePreview.js');

    const view = render(
      <FloatingPanel id="html-win" title="demo.html" onClose={() => {}} minimized={false}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" offloaded={false} />
      </FloatingPanel>,
    );

    const iframe = view.container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    const initialSrcDoc = iframe?.getAttribute('srcdoc');
    const htmlConnected = spyIframeBlankConnected(iframe!);
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);

    // Explicit offload -> iframe blanked while still connected, then unmounted, zero re-sanitization
    view.rerender(
      <FloatingPanel id="html-win" title="demo.html" onClose={() => {}} minimized={true}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" offloaded={true} />
      </FloatingPanel>,
    );
    expect(htmlConnected).toEqual([true]);
    expect(view.container.querySelector('iframe.html-safe-preview-frame')).toBeNull();
    expect(view.getByTestId('html-safe-preview-offloaded')).not.toBeNull();
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);

    // Restore -> immediately remounts identical cached srcDoc
    view.rerender(
      <FloatingPanel id="html-win" title="demo.html" onClose={() => {}} minimized={false}>
        <HtmlSafePreview path="/demo.html" content="<h1>Hello</h1>" offloaded={false} />
      </FloatingPanel>,
    );
    const restored = view.container.querySelector('iframe.html-safe-preview-frame') as HTMLIFrameElement | null;
    expect(restored).not.toBeNull();
    expect(restored?.getAttribute('srcdoc')).toBe(initialSrcDoc);
    expect(mocks.createSafeHtmlPreviewDocument).toHaveBeenCalledTimes(1);
  });

  it('offloads LocalWebPreviewPanel iframe when offloaded prop is set while keeping tunnel and previewUrl alive', async () => {
    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { LocalWebPreviewPanel } = await import('../../src/components/LocalWebPreviewPanel.js');

    const view = render(
      <FloatingPanel id="local-web" title="Local Preview" onClose={() => {}} minimized={false}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} offloaded={false} />
      </FloatingPanel>,
    );

    const frame = await waitFor(() => {
      const el = view.container.querySelector('iframe');
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    expect(frame.getAttribute('src')).toBe('http://127.0.0.1:45123/dashboard');
    const localConnected = spyIframeBlankConnected(frame);
    expect(mocks.openLocalTcpTunnel).toHaveBeenCalledTimes(1);

    // Explicit offload -> offloaded placeholder shown immediately while cross-origin iframe
    // stays connected & hidden until about:blank commits (or fallback timeout), tunnel stays open.
    view.rerender(
      <FloatingPanel id="local-web" title="Local Preview" onClose={() => {}} minimized={true}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} offloaded={true} />
      </FloatingPanel>,
    );
    expect(localConnected).toEqual([true]);
    expect(view.getByTestId('local-web-preview-offloaded')).not.toBeNull();
    expect(view.container.querySelector('iframe:not([data-imcodes-iframe-teardown-sink])')).toBeNull();
    expect(frame.isConnected).toBe(true);
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.getAttribute('src')).toBe('about:blank');
    expect(mocks.closeLocalTcpTunnel).not.toHaveBeenCalled();

    // Once about:blank finishes loading, the buried frame is cleanly removed.
    act(() => {
      frame.dispatchEvent(new Event('load'));
    });
    expect(frame.isConnected).toBe(false);
    expect(view.container.querySelector('iframe')).toBeNull();

    // Restore -> remounts same previewUrl without opening a new tunnel
    view.rerender(
      <FloatingPanel id="local-web" title="Local Preview" onClose={() => {}} minimized={false}>
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/dashboard" launchToken={1} offloaded={false} />
      </FloatingPanel>,
    );
    const restored = view.container.querySelector('iframe:not([data-imcodes-iframe-teardown-sink])') as HTMLIFrameElement | null;
    expect(restored).not.toBeNull();
    expect(restored?.getAttribute('src')).toBe('http://127.0.0.1:45123/dashboard');
    expect(mocks.openLocalTcpTunnel).toHaveBeenCalledTimes(1);
    expect(mocks.closeLocalTcpTunnel).not.toHaveBeenCalled();
  });

  it('destroys ONLYOFFICE DocEditor on minimize without refetching config, remounts on restore, and drops stale async mounts', async () => {
    let configFetches = 0;
    const destroySpy = vi.fn();
    const createdConfigs: Record<string, unknown>[] = [];
    class FakeDocEditor {
      constructor(_id: string, cfg: Record<string, unknown>) {
        createdConfigs.push(cfg);
      }
      destroyEditor = destroySpy;
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = {
      DocEditor: FakeDocEditor,
    };

    const ooPayload = {
      enabled: true,
      engine: 'onlyoffice' as const,
      mode: 'edit' as const,
      allowDownload: true,
      publicUrl: 'https://docs.example.com/onlyoffice',
      scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
      fileUrl: 'https://docs.example.com/file.docx',
      docToken: makeTestDocToken(1),
      editorSessionKey: 'k-1',
      config: { document: { fileType: 'docx', title: 'Spec.docx', key: 'k-1' } },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        configFetches += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(ooPayload),
          json: async () => ooPayload,
        };
      }
      if (url.includes('doc-state')) {
        const body = { docVersion: 1, saveSeq: 0, contentSha256: 'sha-k1' };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const view = render(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={false}
        />
      </FloatingPanel>,
    );

    await waitFor(() => expect(createdConfigs).toHaveLength(1));
    const ooHolder = view.getByTestId('onlyoffice-editor-holder');
    const ooFrame = document.createElement('iframe');
    ooFrame.setAttribute('src', 'https://docs.example.com/onlyoffice/frame');
    ooHolder.appendChild(ooFrame);
    const ooEvents: string[] = [];
    const ooConnected = spyIframeBlankConnected(ooFrame);
    const origSet = Object.getOwnPropertyDescriptor(ooFrame, 'src')!.set!;
    Object.defineProperty(ooFrame, 'src', {
      configurable: true,
      get: () => ooFrame.getAttribute('src') ?? '',
      set(v: string) {
        if (v === 'about:blank') ooEvents.push('blank');
        origSet.call(this, v);
      },
    });
    destroySpy.mockImplementationOnce(() => {
      ooEvents.push('destroy');
    });
    expect(configFetches).toBe(1);
    mocks.cloudDocSubHandlers.get('cdoc_oo')?.({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK,
      docId: 'cdoc_oo',
      docVersion: 1,
      saveSeq: 0,
    });
    await new Promise((r) => setTimeout(r, 10));

    // Explicit offload -> blanks ONLYOFFICE iframe while connected BEFORE destroyEditor(), keeps config cached
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={true}
        />
      </FloatingPanel>,
    );
    expect(ooConnected.length).toBeGreaterThanOrEqual(1);
    expect(ooConnected.every(Boolean)).toBe(true);
    expect(ooEvents[0]).toBe('blank');
    expect(view.queryByTestId('onlyoffice-editor-holder')).toBeNull();
    expect(view.getByTestId('office-preview-offloaded')).not.toBeNull();
    // Cross-origin ONLYOFFICE iframe stays connected & hidden until about:blank commits before destroyEditor() runs.
    expect(ooFrame.isConnected).toBe(true);
    act(() => {
      ooFrame.dispatchEvent(new Event('load'));
    });
    expect(ooEvents).toContain('destroy');
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(ooFrame.isConnected).toBe(false);

    // Restore -> immediately remounts DocEditor with zero config refetch; then rapidly offload before async load resolves
    let resolveStaleScript!: () => void;
    mocks.loadOnlyOfficeScript.mockImplementationOnce(() => new Promise<void>((r) => {
      resolveStaleScript = r;
    }));
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={false}
        />
      </FloatingPanel>,
    );
    await waitFor(() => expect(view.getByTestId('onlyoffice-editor-holder')).not.toBeNull());
    // Offload again before loadOnlyOfficeScript resolves
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={true}
        />
      </FloatingPanel>,
    );
    resolveStaleScript();
    await Promise.resolve();
    await Promise.resolve();
    // Stale async init MUST be dropped — still only 1 editor ever created
    expect(createdConfigs).toHaveLength(1);
    expect(configFetches).toBe(1);

    // Final restore succeeds cleanly
    view.rerender(
      <FloatingPanel id="cloud-docs" title="Spec.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          cloudDocId="cdoc_oo"
          path="Spec.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={false}
        />
      </FloatingPanel>,
    );
    await waitFor(() => expect(createdConfigs).toHaveLength(2));
    expect(configFetches).toBe(1);
  });

  it('awaits Collabora Action_Save_Resp before offloading dirty iframe, keeps write lock if unmounted mid-save, and restores viewport', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const postMessageSpy = vi.fn();
    let configFetches = 0;
    const collaboraPayload = {
      enabled: true,
      engine: 'collabora' as const,
      role: 'editor',
      allowDownload: true,
      canManageShare: true,
      isOwner: true,
      mode: 'edit' as const,
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/cloud-docs/onlyoffice/file/tok',
      fileType: 'docx',
      documentType: 'word',
      editorSessionToken: 'sess-collab-1',
      wopiSrc: 'https://im.example.com/api/wopi/files/cd_cdoc_c1',
      wopiAccessToken: 'secret-wopi',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Fcd_cdoc_c1',
    };

    const extractLastOpId = (): string | null => {
      for (let i = postMessageSpy.mock.calls.length - 1; i >= 0; i -= 1) {
        const raw = postMessageSpy.mock.calls[i]?.[0];
        if (typeof raw !== 'string') continue;
        try {
          const parsed = JSON.parse(raw) as { MessageId?: string; Values?: { ExtendedData?: string } };
          if (parsed.MessageId === 'Action_Save' && parsed.Values?.ExtendedData) {
            const match = parsed.Values.ExtendedData.match(/imcodesOpId=([^\s;&]+)/);
            if (match?.[1]) return match[1];
          }
        } catch { /* ignore */ }
      }
      return null;
    };

    const extractLastCaptureReqId = (): string | null => {
      for (let i = postMessageSpy.mock.calls.length - 1; i >= 0; i -= 1) {
        const msg = postMessageSpy.mock.calls[i]?.[0] as { type?: string; requestId?: string } | undefined;
        if (msg?.type === 'imcodes_capture_viewport' && typeof msg.requestId === 'string') {
          return msg.requestId;
        }
      }
      return null;
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        configFetches += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(collaboraPayload),
          json: async () => collaboraPayload,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderPanel = (minimized: boolean) => (
      <FloatingPanel id="cloud-docs" title="Collab.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_c1"
          path="Collab.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const view = render(renderPanel(false));

    const iframe = await waitFor(() => view.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    const collaboraConnected = spyIframeBlankConnected(iframe);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    const fakeWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWindow });

    // Signal Collabora ready & dirty state
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));

    // 1. Minimize -> sends Action_Save and keeps iframe mounted while save is pending
    view.rerender(renderPanel(true));
    await waitFor(() => expect(extractLastOpId()).not.toBeNull());
    const opId1 = extractLastOpId()!;
    expect(view.queryByTestId('collabora-wopi-iframe')).not.toBeNull();
    expect(view.queryByTestId('office-preview-offloaded')).toBeNull();

    // 2. Rapid restore while save is pending -> late Action_Save_Resp(true) must NOT offload restored editor
    view.rerender(renderPanel(false));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({
        MessageId: 'Action_Save_Resp',
        Values: { success: true, ExtendedData: `imcodesOpId=${opId1}` },
      }),
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(view.queryByTestId('collabora-wopi-iframe')).not.toBeNull();
    expect(view.queryByTestId('office-preview-offloaded')).toBeNull();
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // 3. Re-minimize and reply success=false -> iframe stays mounted (unsaved edits preserved)
    postMessageSpy.mockClear();
    view.rerender(renderPanel(true));
    await waitFor(() => expect(extractLastOpId()).not.toBeNull());
    const opId2 = extractLastOpId()!;
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({
        MessageId: 'Action_Save_Resp',
        Values: { success: false, ExtendedData: `imcodesOpId=${opId2}` },
      }),
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(view.queryByTestId('collabora-wopi-iframe')).not.toBeNull();
    expect(view.queryByTestId('office-preview-offloaded')).toBeNull();

    // 4. Restore then minimize again and confirm save success=true -> captures viewport and offloads
    view.rerender(renderPanel(false));
    postMessageSpy.mockClear();
    view.rerender(renderPanel(true));
    await waitFor(() => expect(extractLastOpId()).not.toBeNull());
    const opId3 = extractLastOpId()!;
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({
        MessageId: 'Action_Save_Resp',
        Values: { success: true, ExtendedData: `imcodesOpId=${opId3}` },
      }),
    }));
    await waitFor(() => expect(extractLastCaptureReqId()).not.toBeNull());
    const captureReqId = extractLastCaptureReqId()!;
    expect(view.queryByTestId('collabora-wopi-iframe')).not.toBeNull();
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: {
        type: 'imcodes_viewport_snapshot',
        requestId: captureReqId,
        snapshot: { scrollTop: 420, scrollLeft: 0, pageIndex: 3, zoomPercent: 125 },
      },
    }));
    await waitFor(() => {
      expect(view.queryByTestId('collabora-wopi-iframe')).toBeNull();
      expect(collaboraConnected[0]).toBe(true);
    });
    expect(view.getByTestId('office-preview-offloaded')).not.toBeNull();

    // 5. Restore with valid token -> zero config refetch, mounts new iframe, sends imcodes_restore_viewport on ready
    postMessageSpy.mockClear();
    view.rerender(renderPanel(false));
    const restoredIframe = await waitFor(() => view.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    expect(configFetches).toBe(1);
    expect(submitSpy).toHaveBeenCalledTimes(2);
    const restoredWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(restoredIframe, 'contentWindow', { configurable: true, value: restoredWindow });
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: restoredWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    await waitFor(() => {
      const restoreMsg = postMessageSpy.mock.calls.find(([msg]) => (
        msg && typeof msg === 'object' && (msg as { type?: string }).type === 'imcodes_restore_viewport'
      ));
      expect(restoreMsg).toBeTruthy();
      expect((restoreMsg?.[0] as { snapshot?: { scrollTop?: number; pageIndex?: number; zoomPercent?: number } }).snapshot).toMatchObject({
        scrollTop: 420,
        pageIndex: 3,
        zoomPercent: 125,
      });
    });

    // 6. Unmounting while Collabora save handoff is pending releases session with collaboraSaving=true
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: restoredWindow,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));
    postMessageSpy.mockClear();
    view.rerender(renderPanel(true));
    await waitFor(() => expect(extractLastOpId()).not.toBeNull());
    view.unmount();
    expect(mocks.releaseCloudDocEditorSession).toHaveBeenCalledWith('cdoc_c1', 'sess-collab-1', true);
  });

  it('awaits Collabora Action_Save_Resp for remote files (serverId) before offloading dirty iframe', async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const postMessageSpy = vi.fn();
    const remotePayload = {
      enabled: true,
      engine: 'collabora' as const,
      role: 'editor',
      allowDownload: true,
      canManageShare: false,
      isOwner: false,
      mode: 'edit' as const,
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/onlyoffice/file/tok',
      fileType: 'docx',
      documentType: 'word',
      wopiSrc: 'https://im.example.com/api/wopi/files/rf_1',
      wopiAccessToken: 'remote-wopi-1',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Frf_1',
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(remotePayload),
          json: async () => remotePayload,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderPanel = (minimized: boolean) => (
      <FloatingPanel id="remote-doc" title="Remote.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          serverId="srv-1"
          path="/docs/Remote.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const view = render(renderPanel(false));
    const iframe = await waitFor(() => view.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    const collaboraConnected = spyIframeBlankConnected(iframe);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    const fakeWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWindow });

    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));

    view.rerender(renderPanel(true));
    let opId: string | null = null;
    await waitFor(() => {
      for (let i = postMessageSpy.mock.calls.length - 1; i >= 0; i -= 1) {
        const raw = postMessageSpy.mock.calls[i]?.[0];
        if (typeof raw !== 'string') continue;
        const parsed = JSON.parse(raw) as { MessageId?: string; Values?: { ExtendedData?: string } };
        if (parsed.MessageId === 'Action_Save' && parsed.Values?.ExtendedData) {
          opId = parsed.Values.ExtendedData.match(/imcodesOpId=([^\s;&]+)/)?.[1] ?? null;
          if (opId) break;
        }
      }
      expect(opId).not.toBeNull();
    });
    expect(view.queryByTestId('collabora-wopi-iframe')).not.toBeNull();

    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWindow,
      data: JSON.stringify({
        MessageId: 'Action_Save_Resp',
        Values: { success: true, ExtendedData: `imcodesOpId=${opId}` },
      }),
    }));
    await waitFor(() => {
      expect(view.queryByTestId('collabora-wopi-iframe')).toBeNull();
      expect(collaboraConnected[0]).toBe(true);
    });
    expect(view.getByTestId('office-preview-offloaded')).not.toBeNull();
  });

  it('keeps dirty ONLYOFFICE editor mounted until clean, captures viewport, and restores viewport on active slot remount', async () => {
    const destroySpy = vi.fn();
    let capturedEvents: {
      onDocumentReady?: () => void;
      onDocumentStateChange?: (evt: { data: boolean }) => void;
    } | null = null;
    let instanceCount = 0;

    class FakeDocEditor {
      constructor(_id: string, cfg: Record<string, unknown>) {
        instanceCount += 1;
        capturedEvents = (cfg.events as typeof capturedEvents) ?? null;
      }
      destroyEditor = destroySpy;
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = {
      DocEditor: FakeDocEditor,
    };

    const ooPayload = {
      enabled: true,
      engine: 'onlyoffice' as const,
      mode: 'edit' as const,
      allowDownload: true,
      publicUrl: 'https://docs.example.com/onlyoffice',
      scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
      fileUrl: 'https://docs.example.com/sheet.xlsx',
      config: { document: { fileType: 'xlsx', title: 'Sheet.xlsx', key: 'oo-vp-1' } },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(ooPayload),
          json: async () => ooPayload,
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderPanel = (minimized: boolean) => (
      <FloatingPanel id="oo-dirty" title="Sheet.xlsx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_oo_dirty"
          path="Sheet.xlsx"
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const view = render(renderPanel(false));
    await waitFor(() => expect(instanceCount).toBe(1));
    capturedEvents!.onDocumentReady?.();

    // Attach fake plugin iframe inside slot root for viewport capture/restore
    const slotRoot = view.getByTestId('office-preview-slot-active');
    const pluginFrame1 = document.createElement('iframe');
    const pluginPost1 = vi.fn();
    const pluginWin1 = { postMessage: pluginPost1 } as unknown as Window;
    Object.defineProperty(pluginFrame1, 'contentWindow', { configurable: true, value: pluginWin1 });
    slotRoot.appendChild(pluginFrame1);

    let channelToken1 = '';
    let editorGen1 = 0;
    pluginPost1.mockImplementation((msg: { type?: string; channelToken?: string; editorGeneration?: number }) => {
      if (msg?.type === 'oo_live_bind' && typeof msg.channelToken === 'string') {
        channelToken1 = msg.channelToken;
        editorGen1 = msg.editorGeneration ?? 0;
      }
    });
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin1,
      data: { type: 'oo_live_hello', documentKey: 'oo-vp-1' },
    }));
    expect(channelToken1).not.toBe('');
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin1,
      data: { type: 'oo_live_ready', channelToken: channelToken1, editorGeneration: editorGen1, documentKey: 'oo-vp-1' },
    }));

    // Mark dirty -> minimize must NOT destroy editor
    capturedEvents!.onDocumentStateChange?.({ data: true });
    view.rerender(renderPanel(true));
    expect(destroySpy).not.toHaveBeenCalled();
    expect(view.queryByTestId('onlyoffice-editor-holder')).not.toBeNull();

    // Mark clean (changes sent to Document Server) while minimized -> captures viewport & destroys
    pluginPost1.mockClear();
    capturedEvents!.onDocumentStateChange?.({ data: false });
    let captureReqId = '';
    await waitFor(() => {
      const capCall = pluginPost1.mock.calls.find(([msg]) => (
        msg && typeof msg === 'object' && (msg as { type?: string }).type === 'oo_live_capture_viewport'
      ));
      expect(capCall).toBeTruthy();
      captureReqId = (capCall?.[0] as { requestId: string }).requestId;
    });
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin1,
      data: {
        type: 'oo_live_viewport_snapshot',
        channelToken: channelToken1,
        editorGeneration: editorGen1,
        requestId: captureReqId,
        snapshot: { sheetName: 'Q4', cellRef: 'B7', zoomPercent: 140 },
      },
    }));
    await waitFor(() => expect(destroySpy).toHaveBeenCalledTimes(1));
    expect(view.getByTestId('office-preview-offloaded')).not.toBeNull();

    // Restore -> remounts active slot and restores viewport once plugin is ready
    view.rerender(renderPanel(false));
    await waitFor(() => expect(instanceCount).toBe(2));
    const slotRoot2 = view.getByTestId('office-preview-slot-active');
    const pluginFrame2 = document.createElement('iframe');
    const pluginPost2 = vi.fn();
    const pluginWin2 = { postMessage: pluginPost2 } as unknown as Window;
    Object.defineProperty(pluginFrame2, 'contentWindow', { configurable: true, value: pluginWin2 });
    slotRoot2.appendChild(pluginFrame2);
    let channelToken2 = '';
    let editorGen2 = 0;
    pluginPost2.mockImplementation((msg: { type?: string; channelToken?: string; editorGeneration?: number }) => {
      if (msg?.type === 'oo_live_bind' && typeof msg.channelToken === 'string') {
        channelToken2 = msg.channelToken;
        editorGen2 = msg.editorGeneration ?? 0;
      }
    });
    capturedEvents!.onDocumentReady?.();
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin2,
      data: { type: 'oo_live_hello', documentKey: 'oo-vp-1' },
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin2,
      data: { type: 'oo_live_ready', channelToken: channelToken2, editorGeneration: editorGen2, documentKey: 'oo-vp-1' },
    }));
    await waitFor(() => {
      const resCall = pluginPost2.mock.calls.find(([msg]) => (
        msg && typeof msg === 'object' && (msg as { type?: string }).type === 'oo_live_restore_viewport'
      ));
      expect(resCall).toBeTruthy();
      expect((resCall?.[0] as { snapshot?: Record<string, unknown> }).snapshot).toMatchObject({
        sheetName: 'Q4',
        cellRef: 'B7',
        zoomPercent: 140,
      });
    });
  });

  it('refreshes expired Collabora WOPI token before remounting and does not mount if re-minimized mid-refresh', async () => {
    const submittedTokens: string[] = [];
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) {
      const input = this.querySelector('input[name="access_token"]') as HTMLInputElement | null;
      submittedTokens.push(input?.value ?? '');
    });

    const basePayload = {
      enabled: true,
      engine: 'collabora' as const,
      role: 'editor',
      allowDownload: true,
      canManageShare: true,
      isOwner: true,
      mode: 'edit' as const,
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/cloud-docs/onlyoffice/file/tok',
      fileType: 'docx',
      documentType: 'word',
      editorSessionToken: 'sess-wopi-1',
      wopiSrc: 'https://im.example.com/api/wopi/files/cd_cdoc_ttl',
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Fcd_cdoc_ttl',
    };

    let configFetches = 0;
    let resolveDelayedFetch: ((payload: Record<string, unknown>) => void) | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/onlyoffice/config')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      configFetches += 1;
      if (configFetches === 1) {
        const payload = { ...basePayload, wopiAccessToken: 'token-1', wopiAccessTokenTtl: Date.now() - 1_000 };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      if (configFetches === 2) {
        const payload = { ...basePayload, wopiAccessToken: 'token-2', wopiAccessTokenTtl: Date.now() + 3600_000, editorSessionToken: 'sess-wopi-2' };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      const delayed = await new Promise<Record<string, unknown>>((resolve) => {
        resolveDelayedFetch = resolve;
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(delayed), json: async () => delayed };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderPanel = (minimized: boolean) => (
      <FloatingPanel id="cloud-ttl" title="TTL.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_ttl"
          path="TTL.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const view = render(renderPanel(false));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    expect(submittedTokens).toEqual(['token-1']);

    // Minimize clean doc (not yet ready -> immediate offload)
    view.rerender(renderPanel(true));
    await waitFor(() => expect(view.getByTestId('office-preview-offloaded')).not.toBeNull());

    // Restore with expired token-1 -> MUST refresh and submit token-2 (never token-1 again)
    view.rerender(renderPanel(false));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));
    expect(configFetches).toBe(2);
    expect(submittedTokens).toEqual(['token-1', 'token-2']);

    // Minimize again with valid token-2, then simulate token expiring via mock clock isn't needed:
    // test valid token-2 restore first -> zero extra config fetch
    view.rerender(renderPanel(true));
    await waitFor(() => expect(view.getByTestId('office-preview-offloaded')).not.toBeNull());
    view.rerender(renderPanel(false));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(3));
    expect(configFetches).toBe(2);
    expect(submittedTokens).toEqual(['token-1', 'token-2', 'token-2']);

    // Now test re-minimizing while refresh is in flight using a fresh document whose token is already expired
    view.unmount();
    configFetches = 2; // next fetch hits delayed branch (configFetches === 3)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/onlyoffice/config')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      configFetches += 1;
      if (configFetches === 3) {
        const payload = { ...basePayload, wopiAccessToken: 'expired-a', wopiAccessTokenTtl: 1_000_000 + 10_000 };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      const delayed = await new Promise<Record<string, unknown>>((resolve) => {
        resolveDelayedFetch = resolve;
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(delayed), json: async () => delayed };
    }));
    submittedTokens.length = 0;
    submitSpy.mockClear();

    const view2 = render(renderPanel(false));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    expect(submittedTokens).toEqual(['expired-a']);
    view2.rerender(renderPanel(true));
    await waitFor(() => expect(view2.getByTestId('office-preview-offloaded')).not.toBeNull());

    // Advance clock past TTL skew -> restore triggers delayed fetch
    nowSpy.mockReturnValue(1_000_000 + 1_000);
    view2.rerender(renderPanel(false));
    await waitFor(() => expect(resolveDelayedFetch).not.toBeNull());
    // Re-minimize while refresh is still in flight
    view2.rerender(renderPanel(true));
    resolveDelayedFetch!({ ...basePayload, wopiAccessToken: 'fresh-b', wopiAccessTokenTtl: 1_000_000 + 3600_000 });
    await waitFor(() => expect(view2.getByTestId('office-preview-offloaded')).not.toBeNull());
    expect(view2.queryByTestId('collabora-wopi-iframe')).toBeNull();
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // Final restore mounts cached fresh-b with ZERO extra fetch
    view2.rerender(renderPanel(false));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2));
    expect(configFetches).toBe(4);
    expect(submittedTokens).toEqual(['expired-a', 'fresh-b']);
  });

  it('guards async offload callbacks against re-dirty mutations and completes on clean-before-failed-ack', async () => {
    // Part A: ONLYOFFICE re-dirties while viewport capture is in flight -> stale snapshot must NOT destroy editor
    const destroySpy = vi.fn();
    let capturedEvents: {
      onDocumentReady?: () => void;
      onDocumentStateChange?: (evt: { data: boolean }) => void;
    } | null = null;
    class FakeDocEditor {
      constructor(_id: string, cfg: Record<string, unknown>) {
        capturedEvents = (cfg.events as typeof capturedEvents) ?? null;
      }
      destroyEditor = destroySpy;
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = {
      DocEditor: FakeDocEditor,
    };

    const ooPayload = {
      enabled: true,
      engine: 'onlyoffice' as const,
      mode: 'edit' as const,
      allowDownload: true,
      publicUrl: 'https://docs.example.com/onlyoffice',
      scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
      fileUrl: 'https://docs.example.com/race.xlsx',
      config: { document: { fileType: 'xlsx', title: 'Race.xlsx', key: 'oo-race-1' } },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(ooPayload), json: async () => ooPayload };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderOo = (minimized: boolean) => (
      <FloatingPanel id="oo-race" title="Race.xlsx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_oo_race"
          path="Race.xlsx"
          mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const ooView = render(renderOo(false));
    await waitFor(() => expect(capturedEvents).not.toBeNull());
    capturedEvents!.onDocumentReady?.();

    const slotRoot = ooView.getByTestId('office-preview-slot-active');
    const pluginFrame = document.createElement('iframe');
    const pluginPost = vi.fn();
    const pluginWin = { postMessage: pluginPost } as unknown as Window;
    Object.defineProperty(pluginFrame, 'contentWindow', { configurable: true, value: pluginWin });
    slotRoot.appendChild(pluginFrame);
    let channelToken = '';
    let editorGen = 0;
    pluginPost.mockImplementation((msg: { type?: string; channelToken?: string; editorGeneration?: number }) => {
      if (msg?.type === 'oo_live_bind' && typeof msg.channelToken === 'string') {
        channelToken = msg.channelToken;
        editorGen = msg.editorGeneration ?? 0;
      }
    });
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: { type: 'oo_live_hello', documentKey: 'oo-race-1' },
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: { type: 'oo_live_ready', channelToken, editorGeneration: editorGen, documentKey: 'oo-race-1' },
    }));

    // Minimize -> sends oo_live_capture_viewport; re-dirty BEFORE snapshot arrives
    ooView.rerender(renderOo(true));
    let capReqId = '';
    await waitFor(() => {
      const call = pluginPost.mock.calls.find(([msg]) => (
        msg && typeof msg === 'object' && (msg as { type?: string }).type === 'oo_live_capture_viewport'
      ));
      expect(call).toBeTruthy();
      capReqId = (call?.[0] as { requestId: string }).requestId;
    });
    capturedEvents!.onDocumentStateChange?.({ data: true });
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: pluginWin,
      data: {
        type: 'oo_live_viewport_snapshot',
        channelToken,
        editorGeneration: editorGen,
        requestId: capReqId,
        snapshot: { sheetName: 'S1', zoomPercent: 110 },
      },
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(destroySpy).not.toHaveBeenCalled();
    expect(ooView.queryByTestId('onlyoffice-editor-holder')).not.toBeNull();
    ooView.unmount();

    // Part B & C: Collabora re-dirty during save ack (stays mounted) & clean-before-failed-ack (offloads)
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    const postMessageSpy = vi.fn();
    const collabPayload = {
      enabled: true,
      engine: 'collabora' as const,
      role: 'editor',
      allowDownload: true,
      canManageShare: true,
      isOwner: true,
      mode: 'edit' as const,
      publicUrl: 'https://im.example.com/collabora',
      fileUrl: '/api/cloud-docs/onlyoffice/file/tok',
      fileType: 'docx',
      documentType: 'word',
      editorSessionToken: 'sess-race-c1',
      wopiSrc: 'https://im.example.com/api/wopi/files/cd_cdoc_race_c1',
      wopiAccessToken: 'wopi-race-1',
      wopiAccessTokenTtl: Date.now() + 3600_000,
      collaboraUrl: 'https://im.example.com/collabora/browser/abc/cool.html?WOPISrc=https%3A%2F%2Fim.example.com%2Fapi%2Fwopi%2Ffiles%2Fcd_cdoc_race_c1',
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/onlyoffice/config')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(collabPayload), json: async () => collabPayload };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));
    const lastOpId = (): string | null => {
      for (let i = postMessageSpy.mock.calls.length - 1; i >= 0; i -= 1) {
        const raw = postMessageSpy.mock.calls[i]?.[0];
        if (typeof raw !== 'string') continue;
        try {
          const parsed = JSON.parse(raw) as { MessageId?: string; Values?: { ExtendedData?: string } };
          if (parsed.MessageId === 'Action_Save' && parsed.Values?.ExtendedData) {
            return parsed.Values.ExtendedData.match(/imcodesOpId=([^\s;&]+)/)?.[1] ?? null;
          }
        } catch { /* ignore */ }
      }
      return null;
    };

    const renderCollab = (minimized: boolean) => (
      <FloatingPanel id="collab-race" title="Race.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_race_c1"
          path="Race.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const collabView = render(renderCollab(false));
    const iframe = await waitFor(() => collabView.getByTestId('collabora-wopi-iframe') as HTMLIFrameElement);
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    const fakeWin = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin });

    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWin,
      data: JSON.stringify({ MessageId: 'App_LoadingStatus', Values: { Status: 'Document_Loaded' } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWin,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));

    // Minimize -> save starts; re-dirty arrives before Action_Save_Resp(true) -> must NOT clear dirty or offload
    collabView.rerender(renderCollab(true));
    await waitFor(() => expect(lastOpId()).not.toBeNull());
    const opA = lastOpId()!;
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWin,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: true } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWin,
      data: JSON.stringify({ MessageId: 'Action_Save_Resp', Values: { success: true, ExtendedData: `imcodesOpId=${opA}` } }),
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(collabView.queryByTestId('collabora-wopi-iframe')).not.toBeNull();
    expect(collabView.queryByTestId('office-preview-offloaded')).toBeNull();

    // Reverse boundary: restore -> minimize -> save starts; newer Modified:false arrives BEFORE Action_Save_Resp(false)
    collabView.rerender(renderCollab(false));
    postMessageSpy.mockClear();
    collabView.rerender(renderCollab(true));
    await waitFor(() => expect(lastOpId()).not.toBeNull());
    const opB = lastOpId()!;
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWin,
      data: JSON.stringify({ MessageId: 'Doc_ModifiedStatus', Values: { Modified: false } }),
    }));
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://im.example.com',
      source: fakeWin,
      data: JSON.stringify({ MessageId: 'Action_Save_Resp', Values: { success: false, ExtendedData: `imcodesOpId=${opB}` } }),
    }));
    await waitFor(() => {
      const cap = postMessageSpy.mock.calls.find(([msg]) => (
        msg && typeof msg === 'object' && (msg as { type?: string }).type === 'imcodes_capture_viewport'
      ));
      expect(cap).toBeTruthy();
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://im.example.com',
        source: fakeWin,
        data: {
          type: 'imcodes_viewport_snapshot',
          requestId: (cap?.[0] as { requestId: string }).requestId,
          snapshot: { scrollTop: 0, scrollLeft: 0 },
        },
      }));
    });
    await waitFor(() => expect(collabView.queryByTestId('collabora-wopi-iframe')).toBeNull());
    expect(collabView.getByTestId('office-preview-offloaded')).not.toBeNull();
  });

  it('refreshes ONLYOFFICE document key on restore after terminal docVersion save while reusing key on same-version save', async () => {
    const createdKeys: string[] = [];
    let latestEvents: { onRequestRefreshFile?: () => void } | null = null;
    class FakeDocEditor {
      constructor(_id: string, cfg: Record<string, unknown>) {
        const doc = cfg.document as { key?: string } | undefined;
        createdKeys.push(doc?.key ?? '');
        latestEvents = (cfg.events as typeof latestEvents) ?? null;
      }
      destroyEditor = vi.fn();
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = {
      DocEditor: FakeDocEditor,
    };

    let configFetches = 0;
    let serverDocVersion = 1;
    let serverSaveSeq = 0;
    const makePayload = (key: string, docVersion: number) => ({
      enabled: true,
      engine: 'onlyoffice' as const,
      mode: 'edit' as const,
      allowDownload: true,
      publicUrl: 'https://docs.example.com/onlyoffice',
      scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
      fileUrl: 'https://docs.example.com/ver.docx',
      docToken: makeTestDocToken(docVersion),
      editorSessionKey: key,
      config: { document: { fileType: 'docx', title: 'Ver.docx', key } },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        configFetches += 1;
        const payload = makePayload(`key-v${serverDocVersion}`, serverDocVersion);
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      if (url.includes('doc-state')) {
        const body = { docVersion: serverDocVersion, saveSeq: serverSaveSeq, contentSha256: `sha-${serverDocVersion}-${serverSaveSeq}` };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderPanel = (minimized: boolean) => (
      <FloatingPanel id="oo-ver" title="Ver.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_oo_ver"
          path="Ver.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const view = render(renderPanel(false));
    await waitFor(() => expect(createdKeys).toEqual(['key-v1']));
    const listener = mocks.cloudDocSubHandlers.get('cdoc_oo_ver');
    expect(listener).toBeDefined();

    // Establish baseline docVersion=1 while mounted
    listener!({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK,
      docId: 'cdoc_oo_ver',
      docVersion: 1,
      saveSeq: 0,
    });
    await new Promise((r) => setTimeout(r, 20));

    // 1. Minimize -> same-version forcesave (docVersion=1, saveSeq=1) from own key-v1 -> restore reuses key-v1 (0 refetch)
    view.rerender(renderPanel(true));
    await waitFor(() => expect(view.getByTestId('office-preview-offloaded')).not.toBeNull());
    serverSaveSeq = 1;
    listener!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_oo_ver',
      docVersion: 1,
      saveSeq: 1,
      contentSha256: 'sha-1-1',
      originEditorSessionKey: 'key-v1',
    });
    view.rerender(renderPanel(false));
    await waitFor(() => expect(createdKeys).toEqual(['key-v1', 'key-v1']));
    expect(configFetches).toBe(1);

    // 2. Minimize -> terminal save completes on server (docVersion=2) WITHOUT delivering WS CLOUD_DOC_UPDATED ->
    //    restore checks fetchCloudDocState, sees v2 > v1, and refreshes config for key-v2.
    view.rerender(renderPanel(true));
    await waitFor(() => expect(view.getByTestId('office-preview-offloaded')).not.toBeNull());
    serverDocVersion = 2;
    view.rerender(renderPanel(false));
    await waitFor(() => expect(createdKeys).toEqual(['key-v1', 'key-v1', 'key-v2']));
    expect(configFetches).toBe(2);

    // 3. If a terminal save races between doc-state check and mount, ONLYOFFICE onRequestRefreshFile refreshes config.
    serverDocVersion = 3;
    latestEvents?.onRequestRefreshFile?.();
    await waitFor(() => expect(createdKeys).toEqual(['key-v1', 'key-v1', 'key-v2', 'key-v3']));
    expect(configFetches).toBe(3);
  });

  it('refreshes ONLYOFFICE key when first version ACK arrives after minimize or remote activeKey changes, while reusing unchanged remote activeKey', async () => {
    const createdKeys: string[] = [];
    class FakeDocEditor {
      constructor(_id: string, cfg: Record<string, unknown>) {
        const doc = cfg.document as { key?: string } | undefined;
        createdKeys.push(doc?.key ?? '');
      }
      destroyEditor = vi.fn();
    }
    (window as unknown as { DocsAPI: { DocEditor: typeof FakeDocEditor } }).DocsAPI = {
      DocEditor: FakeDocEditor,
    };

    // Part A: Cloud doc minimized immediately BEFORE first DOC_SUBSCRIBE_ACK arrives (docToken absent -> unknown baseline -> refreshes;
    //         docToken v1 present -> late ACK v1 then terminal v2 -> refreshes key-v2)
    let cloudFetches = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        cloudFetches += 1;
        const key = cloudFetches === 1 ? 'late-k1' : 'late-k2';
        const payload = {
          enabled: true,
          engine: 'onlyoffice' as const,
          mode: 'edit' as const,
          allowDownload: true,
          publicUrl: 'https://docs.example.com/onlyoffice',
          scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
          fileUrl: 'https://docs.example.com/late.docx',
          docToken: makeTestDocToken(cloudFetches === 1 ? 1 : 2),
          editorSessionKey: key,
          config: { document: { fileType: 'docx', title: 'Late.docx', key } },
        };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      if (url.includes('doc-state')) {
        const body = { docVersion: cloudFetches === 1 ? 1 : 2, saveSeq: 0, contentSha256: 'sha-late' };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const renderCloud = (minimized: boolean) => (
      <FloatingPanel id="oo-late" title="Late.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          cloudDocId="cdoc_oo_late"
          path="Late.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const cloudView = render(renderCloud(false));
    await waitFor(() => expect(createdKeys).toEqual(['late-k1']));
    cloudView.rerender(renderCloud(true));
    await waitFor(() => expect(cloudView.getByTestId('office-preview-offloaded')).not.toBeNull());
    const lateListener = mocks.cloudDocSubHandlers.get('cdoc_oo_late');
    expect(lateListener).toBeDefined();
    lateListener!({
      type: GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK,
      docId: 'cdoc_oo_late',
      docVersion: 1,
      saveSeq: 0,
    });
    lateListener!({
      type: GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED,
      docId: 'cdoc_oo_late',
      docVersion: 2,
      saveSeq: 1,
      contentSha256: 'sha-late-2',
      originEditorSessionKey: 'late-k1',
    });
    cloudView.rerender(renderCloud(false));
    await waitFor(() => expect(createdKeys).toEqual(['late-k1', 'late-k2']));
    expect(cloudFetches).toBe(2);
    cloudView.unmount();

    // Part B: Remote file (serverId) ONLYOFFICE: unchanged activeKey fast-resumes (0 config refetch);
    //         terminal save advancing activeKey refreshes config before mounting new instance.
    createdKeys.length = 0;
    let remoteFetches = 0;
    let serverActiveKey = 'rf-key-0';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/onlyoffice/config')) {
        remoteFetches += 1;
        const payload = {
          enabled: true,
          engine: 'onlyoffice' as const,
          mode: 'edit' as const,
          allowDownload: true,
          publicUrl: 'https://docs.example.com/onlyoffice',
          scriptUrl: 'https://docs.example.com/onlyoffice/web-apps/apps/api/documents/api.js',
          fileUrl: 'https://docs.example.com/remote.docx',
          editorSessionKey: serverActiveKey,
          config: { document: { fileType: 'docx', title: 'Remote.docx', key: serverActiveKey } },
        };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      if (url.includes('/doc-state')) {
        const body = { contentSha256: 'rf-sha', sizeBytes: 100, mtimeMs: 1, activeKey: serverActiveKey, checkedAt: Date.now() };
        return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
      }
      return { ok: false, status: 404, text: async () => '' };
    }));

    const renderRemote = (minimized: boolean) => (
      <FloatingPanel id="oo-remote" title="Remote.docx" onClose={() => {}} minimized={minimized}>
        <OfficePreview
          serverId="srv-rf"
          path="/docs/Remote.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={minimized}
        />
      </FloatingPanel>
    );

    const remoteView = render(renderRemote(false));
    await waitFor(() => expect(createdKeys).toEqual(['rf-key-0']));
    expect(remoteFetches).toBe(1);

    // Same activeKey (e.g. forcesave status=6) -> fast resume with ZERO config refetch
    remoteView.rerender(renderRemote(true));
    await waitFor(() => expect(remoteView.getByTestId('office-preview-offloaded')).not.toBeNull());
    remoteView.rerender(renderRemote(false));
    await waitFor(() => expect(createdKeys).toEqual(['rf-key-0', 'rf-key-0']));
    expect(remoteFetches).toBe(1);

    // Terminal save advances server activeKey -> restore MUST refresh config and mount rf-key-1
    remoteView.rerender(renderRemote(true));
    await waitFor(() => expect(remoteView.getByTestId('office-preview-offloaded')).not.toBeNull());
    serverActiveKey = 'rf-key-1';
    remoteView.rerender(renderRemote(false));
    await waitFor(() => expect(createdKeys).toEqual(['rf-key-0', 'rf-key-0', 'rf-key-1']));
    expect(remoteFetches).toBe(2);
  });

  it('offloads local DOCX fallback iframe when offloaded prop is set and remounts cached srcDoc without re-parsing', async () => {
    const docxBytes = new TextEncoder().encode('fake-docx-bytes').buffer;
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => docxBytes,
    })));

    const { FloatingPanel } = await import('../../src/components/FloatingPanel.js');
    const { default: OfficePreview } = await import('../../src/components/OfficePreview.js');

    const view = render(
      <FloatingPanel id="file-docx" title="Local.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={false}
        />
      </FloatingPanel>,
    );

    const frame = await waitFor(() => view.getByTestId('docx-preview-frame') as HTMLIFrameElement);
    const initialSrcDoc = frame.getAttribute('srcdoc');
    const docxConnected = spyIframeBlankConnected(frame);
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);

    // Explicit offload -> iframe blanked while connected, then removed, cached srcDoc preserved
    view.rerender(
      <FloatingPanel id="file-docx" title="Local.docx" onClose={() => {}} minimized={true}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={true}
        />
      </FloatingPanel>,
    );
    expect(docxConnected).toEqual([true]);
    expect(view.queryByTestId('docx-preview-frame')).toBeNull();
    expect(view.getByTestId('docx-preview-offloaded')).not.toBeNull();
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);

    // Restore -> instant remount with identical srcDoc and ZERO re-parse
    view.rerender(
      <FloatingPanel id="file-docx" title="Local.docx" onClose={() => {}} minimized={false}>
        <OfficePreview
          srcUrl="https://im.example.com/local.docx"
          path="Local.docx"
          mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          offloaded={false}
        />
      </FloatingPanel>,
    );
    const restored = view.getByTestId('docx-preview-frame') as HTMLIFrameElement;
    expect(restored.getAttribute('srcdoc')).toBe(initialSrcDoc);
    expect(mocks.docxRenderAsync).toHaveBeenCalledTimes(1);
  });
});
